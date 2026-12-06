/**
 * circuitVerifier — pre-flight safety check run when the user presses Run.
 *
 * Runs a one-shot ngspice solve against the current canvas and inspects the
 * branch currents for real-world fault conditions:
 *
 *   - **Short circuit**: any voltage source delivering current well above what
 *     a sensible circuit needs (default threshold: 500 mA). Catches the
 *     classic "5 V tied straight to GND" bug.
 *   - **LED overcurrent**: forward current above the datasheet absolute max
 *     (20 mA for standard 5 mm LEDs). Catches missing or undersized series
 *     resistors.
 *   - **Resistor overpower**: I²·R > rated power (1/4 W default). Catches
 *     load resistors that would burn out in the real world.
 *   - **Disconnected indicator**: an LED that's fully wired but carries
 *     zero current — usually means the user forgot a switch / power tie.
 *
 * Results are split into `errors` (severe enough to block the user with a
 * confirm dialog) and `warnings` (non-blocking — the simulation can proceed).
 *
 * The verifier never throws; if ngspice fails to converge it returns a
 * single solver-error warning and the rest of the rules are skipped.
 */
import { GROUND_PIN_RE, buildNetlist } from '../spice/NetlistBuilder';
import { MIN_SUPPLY_LIMIT_A, RELAY_PULL_IN_FRACTION, relayCoilOf } from '../spice/componentToSpice';
import { parseValueWithUnits } from '../spice/valueParser';
import { runNetlist as runSpice } from '../spice/runNetlist';
import { UnionFind } from '../spice/unionFind';
import { BOARD_PIN_GROUPS, auxRailNetName } from '../spice/boardPinGroups';
import { breadboardGroupKey, isBreadboard } from '../../utils/breadboardNets';
import type { BuildNetlistInput, ElectricalSolveResult } from '../spice/types';
import { COMPONENT_RATINGS } from './componentRatings';
import { LED_UNLIMITED_AMPS } from '../ledLimits';

export type WarningSeverity = 'error' | 'warning';
export type WarningCode =
  | 'solver-failed'
  | 'unstable-solve'
  | 'short-circuit'
  | 'source-overload'
  | 'led-overcurrent'
  | 'over-voltage'
  | 'reverse-polarity'
  | 'missing-connection'
  | 'power-short'
  | 'shorted-component'
  | 'resistor-overpower'
  | 'led-no-current'
  | 'led-reverse-biased'
  | 'unpowered-net'
  | 'no-return-path'
  | 'voltage-mismatch';

export interface CircuitWarning {
  severity: WarningSeverity;
  code: WarningCode;
  /** Component this warning is attached to (when applicable). */
  componentId?: string;
  /** Human-readable message — already includes units and the actual value. */
  message: string;
  /** Extra diagnostic value (current in A, power in W, …). */
  metric?: number;
}

export interface VerificationResult {
  errors: CircuitWarning[];
  warnings: CircuitWarning[];
  /** Number of components inspected — useful for "nothing to check" UI. */
  componentsChecked: number;
  /** The full solve result, surfaced so callers can do extra checks. */
  solve?: ElectricalSolveResult;
}

// ── Rule thresholds (overridable per call) ────────────────────────────────

export interface VerifierConfig {
  /** Source current above this is flagged as a probable short circuit (A). */
  shortCircuitAmps: number;
  /** LED forward current above this is flagged as overcurrent (A). */
  ledMaxAmps: number;
  /** Default resistor power rating, W. Used when no property override. */
  resistorMaxWatts: number;
  /** Below this the LED is "wired but dark" — surface a hint. */
  ledMinAmps: number;
  /**
   * Below this forward current an LED is simply off, as the circuit asks:
   * junction leakage behind a comparator's low output or an off transistor
   * (picoamperes), or an open contact's 1 GOhm (a few nA at the voltages
   * these circuits use). Between this and ledMinAmps it conducts but is
   * starved by a resistance of megaohms in series (velxio/velxio-prod#134).
   */
  ledOffAmps: number;
}


/**
 * An LED backwards by more than this is reported as wired backwards: past
 * any leakage a forward circuit leaves across a dark LED (an LM358's low
 * output sits a few millivolts from ground).
 */
const LED_REVERSE_HINT_VOLTS = 0.5;
/** The reverse voltage most LEDs are rated to withstand (5 mm LED datasheets: VR = 5 V). */
const LED_REVERSE_RATED_VOLTS = 5;

export const DEFAULT_CONFIG: VerifierConfig = {
  shortCircuitAmps: 0.5,
  ledMaxAmps: 0.02,
  resistorMaxWatts: 0.25,
  ledMinAmps: 1e-6,
  ledOffAmps: 1e-7,
};

// ── What joins a supply pin to ground (power-short) ──────────────────────

/** A breadboard group key as a person finds it on the canvas. */
function stripLabel(componentId: string, metadataId: string, key: string): string {
  if (isBreadboard(metadataId)) {
    const col = /^col(\d+)([tb])$/.exec(key);
    if (col) return `strip ${col[1]}${col[2]} of breadboard ${componentId} (column ${col[1]}, holes ${col[2] === 't' ? 'a-e' : 'f-j'})`;
    const rail = /^rail([tb])([pn])$/.exec(key);
    if (rail) return `the ${rail[1] === 't' ? 'top' : 'bottom'} ${rail[2] === 'p' ? '+' : '−'} rail of breadboard ${componentId}`;
  }
  return `the internally joined pins ${key} of ${componentId}`;
}

/** "lcd1's GND, VCC, SDA and SCL pins", grouped per part in the order met. */
function pinList(pins: Array<[string, string]>): string {
  const byPart = new Map<string, string[]>();
  for (const [comp, pin] of pins) {
    const list = byPart.get(comp) ?? [];
    if (!list.includes(pin)) list.push(pin);
    byPart.set(comp, list);
  }
  const and = (xs: string[]): string =>
    xs.length <= 1 ? (xs[0] ?? '') : `${xs.slice(0, -1).join(', ')} and ${xs[xs.length - 1]}`;
  return and(
    Array.from(byPart, ([comp, names]) => `${comp}'s ${and(names)} pin${names.length > 1 ? 's' : ''}`),
  );
}

/**
 * The power-short message for `pin` of `boardId`, whose net is ground: what
 * joins it to a ground pin on the shortest path through the wires, and when
 * that path runs through a breadboard strip (or a part that joins some of its
 * own pins), the strip and every part pin it holds. A header pushed down one
 * strip shorts all its pins, and "the 3V3 pin is wired to ground" alone
 * named nothing the user could find (velxio/velxio-prod#21).
 */
function powerShortMessage(input: BuildNetlistInput, boardId: string, pin: string): string {
  const fallback = `Power is shorted to ground — the ${pin} supply pin of ${boardId} is wired to ground (GND). Remove that connection; it would dump the full supply current through the wire.`;
  const meta = new Map<string, string>();
  for (const c of input.components) meta.set(c.id, c.metadataId);
  const boardGround = new Map<string, Set<string>>();
  for (const b of input.boards) boardGround.set(b.id, new Set(b.groundPinNames ?? []));
  const adj = new Map<string, string[]>();
  const link = (a: string, b: string) => {
    (adj.get(a) ?? adj.set(a, []).get(a)!).push(b);
    (adj.get(b) ?? adj.set(b, []).get(b)!).push(a);
  };
  // `group|<comp>|<key>` stands for a strip: every hole of it a wire touches.
  const groupOf = (comp: string, pinName: string): string | null => {
    const m = meta.get(comp);
    if (!m || !isBreadboard(m)) return null;
    const key = breadboardGroupKey(m, pinName);
    return key ? `group|${comp}|${key}` : null;
  };
  const holders = new Map<string, Array<[string, string]>>();
  for (const wire of input.wires) {
    const a = `${wire.start.componentId}:${wire.start.pinName}`;
    const b = `${wire.end.componentId}:${wire.end.pinName}`;
    link(a, b);
    for (const [end, other] of [
      [wire.start, wire.end],
      [wire.end, wire.start],
    ] as const) {
      const g = groupOf(end.componentId, end.pinName);
      if (!g) continue;
      link(`${end.componentId}:${end.pinName}`, g);
      if (other.componentId !== end.componentId) {
        (holders.get(g) ?? holders.set(g, []).get(g)!).push([other.componentId, other.pinName]);
      }
    }
  }
  const isGround = (key: string): boolean => {
    if (key.startsWith('group|')) return false;
    const i = key.indexOf(':');
    const comp = key.slice(0, i);
    const name = key.slice(i + 1);
    const m = meta.get(comp);
    if (m && (isBreadboard(m) || m.startsWith('instr-'))) return false;
    return boardGround.get(comp)?.has(name) === true || GROUND_PIN_RE.test(name);
  };
  const start = `${boardId}:${pin}`;
  const parent = new Map<string, string | null>([[start, null]]);
  const queue = [start];
  let hit: string | null = null;
  while (queue.length && !hit) {
    const at = queue.shift()!;
    for (const next of adj.get(at) ?? []) {
      if (parent.has(next)) continue;
      parent.set(next, at);
      if (isGround(next)) {
        hit = next;
        break;
      }
      queue.push(next);
    }
  }
  if (!hit) return fallback;
  const strips: string[] = [];
  for (let at: string | null = hit; at; at = parent.get(at) ?? null) {
    if (at.startsWith('group|')) strips.unshift(at);
  }
  const i = hit.indexOf(':');
  const ground = `${hit.slice(0, i)}'s ${hit.slice(i + 1)} pin`;
  if (strips.length === 0) {
    return `Power is shorted to ground — the ${pin} supply pin of ${boardId} is wired to ground (${ground}). Remove that connection; it would dump the full supply current through the wire.`;
  }
  const label = (g: string): string => {
    const [, comp, key] = g.split('|');
    return stripLabel(comp, meta.get(comp) ?? '', key);
  };
  // Every strip the path crosses, in order: a wire from one strip to another
  // carries the short on, and naming only the first one (with the supply pin
  // as all it "joins") pointed at nothing wrong.
  const last = strips[strips.length - 1];
  const held = holders.get(last) ?? [];
  // One pin on the last strip that is the ground pin itself is said already.
  const where =
    held.length > 1
      ? `, which joins ${pinList(held)}`
      : held.length === 1 && `${held[0][0]}:${held[0][1]}` !== hit
        ? `, where ${pinList(held)} is`
        : '';
  const [, comp] = last.split('|');
  const onBreadboard = strips.every((g) => isBreadboard(meta.get(g.split('|')[1]) ?? ''));
  const advice =
    strips.length > 1
      ? 'A wire between two strips joins them into one connection: remove the wire that carries the supply across, or move those pins apart.'
      : onBreadboard
        ? 'All the holes of a breadboard strip or rail are one connection: put those pins in separate strips, or remove the wire that joins them.'
        : `${comp} joins those pins itself: remove the wire that brings the supply to them.`;
  return (
    `Power is shorted to ground — the ${pin} supply pin of ${boardId} reaches ground (${ground}) through ` +
    `${strips.map(label).join(', then a wire to ')}${where}. ${advice}`
  );
}

// ── Public API ───────────────────────────────────────────────────────────

/** Build a netlist, solve, and return any safety warnings. */
export async function verifyCircuit(
  input: BuildNetlistInput,
  partialConfig: Partial<VerifierConfig> = {},
): Promise<VerificationResult> {
  const config = { ...DEFAULT_CONFIG, ...partialConfig };
  const errors: CircuitWarning[] = [];
  const warnings: CircuitWarning[] = [];

  // Branch-current vectors that the solver returned as NaN / Infinity.
  // A non-finite branch current is not "no current" — it means ngspice
  // could not find a stable operating point for that source (the classic
  // case: a forward-biased LED with no series resistor, or a dead short).
  // We must NOT silently treat these as 0 A; they get surfaced as a
  // blocking "cannot emulate" fault below.
  const nonFiniteBranches = new Set<string>();

  // Run a forced .op solve so currents are scalar and deterministic.
  const opInput: BuildNetlistInput = { ...input, analysis: { kind: 'op' } };
  const { netlist, pinNetMap } = buildNetlist(opInput);

  // ── Board over-voltage (graph-based, no solve) ─────────────────────────
  // Runs BEFORE the solve so it still reports even when an external source on
  // a board's vcc rail makes the .op singular. A board's supply pins collapse
  // to self-driven rail nets (main pins → `vcc_rail`, off-voltage pins →
  // `aux_rail_*`), each held at its nominal voltage, so an over-voltage can't
  // be read from node voltages — instead check the wiring directly: a power
  // source wired to a board supply pin whose nominal voltage exceeds that
  // pin's rating. Non-blocking.
  const boardWarned = new Set<string>();
  for (const board of input.boards) {
    if (!board.boardKind) continue;
    const rating = COMPONENT_RATINGS[board.boardKind];
    if (!rating) continue;
    for (const wire of input.wires) {
      if (boardWarned.has(board.id)) break;
      for (const [boardEnd, srcEnd] of [
        [wire.start, wire.end],
        [wire.end, wire.start],
      ] as const) {
        if (boardEnd.componentId !== board.id) continue;
        const sp = rating.supplyPins.find((p) => p.name === boardEnd.pinName);
        if (!sp) continue;
        const src = input.components.find((c) => c.id === srcEnd.componentId);
        if (!src) continue;
        const info = sourceInfo(src);
        if (!info || !info.posPins.includes(srcEnd.pinName)) continue;
        if (info.volts > sp.absMaxVoltage) {
          boardWarned.add(board.id);
          warnings.push({
            severity: 'warning',
            code: 'over-voltage',
            componentId: board.id,
            message: `${rating.label} ${board.id} has ${formatVolts(info.volts)} wired to its ${sp.name} pin — above its ${formatVolts(
              sp.absMaxVoltage,
            )} maximum. Real hardware would likely be damaged. Use the correct supply voltage (a regulator or level shifter).`,
            metric: info.volts,
          });
          break;
        }
      }
    }
  }

  // ── Wiring ERC (graph-based, no solve) ─────────────────────────────────
  // Bad-connection checks that don't need a solve, so they run even when the
  // circuit is too incomplete to solve. Build a per-component set of wired pin
  // names from the wires first.
  const wiredPins = new Map<string, Set<string>>();
  for (const wire of input.wires) {
    for (const end of [wire.start, wire.end]) {
      let s = wiredPins.get(end.componentId);
      if (!s) {
        s = new Set();
        wiredPins.set(end.componentId, s);
      }
      s.add(end.pinName);
    }
  }
  const pinWired = (set: Set<string> | undefined, name: string): boolean => {
    if (!set) return false;
    if (set.has(name)) return true;
    // Tolerate ASCII '-' vs the Unicode minus on an electrolytic cap's "−" pin.
    if (name === '−' && set.has('-')) return true;
    if (name === '-' && set.has('−')) return true;
    return false;
  };

  // Missing power: a rated peripheral wired into the circuit but missing its
  // supply or ground connection won't work. (Boards live in input.boards, not
  // input.components, so they're correctly excluded — a board self-powers.)
  for (const comp of input.components) {
    const rating = COMPONENT_RATINGS[comp.metadataId];
    if (!rating) continue;
    const set = wiredPins.get(comp.id);
    if (!set || set.size === 0) continue; // not connected yet — not a mistake
    // A part the simulation feeds from the rail when its pins are left
    // unwired works on the canvas: say what it runs from, and that a real
    // one would not (velxio/velxio-prod#252).
    const railVolts = input.boards[0]?.vcc ?? 5;
    if (!rating.supplyPins.some((sp) => pinWired(set, sp.name))) {
      const pin = rating.supplyPins[0]?.name ?? 'VCC';
      warnings.push({
        severity: 'warning',
        code: 'missing-connection',
        componentId: comp.id,
        message: rating.railWhenUnwired
          ? `${rating.label} ${comp.id}'s ${pin} pin isn't wired: the simulation runs it from the ${formatVolts(railVolts)} ${input.boards.length > 0 ? 'board rail' : 'default rail'}, but a real one would have no supply. Wire ${pin} to the supply it should run from.`
          : `${rating.label} ${comp.id} is wired up but its power (VCC) pin isn't connected — connect it to a supply or it won't work.`,
      });
    }
    if (!rating.gndPins.some((g) => pinWired(set, g))) {
      const pin = rating.gndPins[0] ?? 'GND';
      warnings.push({
        severity: 'warning',
        code: 'missing-connection',
        componentId: comp.id,
        message: rating.railWhenUnwired
          ? `${rating.label} ${comp.id}'s ${pin} pin isn't wired: the simulation ties it to ground, but a real one would have no return. Wire ${pin} to ground (or to the negative supply).`
          : `${rating.label} ${comp.id} is wired up but its ground (GND) pin isn't connected — connect GND or it won't work.`,
      });
    }
  }

  // Dangling two-terminal part: a resistor / LED / capacitor / diode connected
  // on only one side has no current path through it.
  for (const comp of input.components) {
    const pins = twoTerminalPins(comp.metadataId);
    if (!pins) continue;
    const set = wiredPins.get(comp.id);
    if (!set) continue;
    if (pinWired(set, pins[0]) !== pinWired(set, pins[1])) {
      warnings.push({
        severity: 'warning',
        code: 'missing-connection',
        componentId: comp.id,
        message: `${comp.metadataId} ${comp.id} is connected on only one side — its other terminal is floating, so no current can flow through it.`,
      });
    }
  }

  // Power rail tied to ground: a board supply pin (one the board declares as
  // its rail or aux rail, or a wired pin named like one) whose net is ground
  // shorts that supply. When a board drives the rail and no battery/signal-
  // generator source is present, the current-based short-circuit rule (which
  // only inspects those sources) misses it — so name it structurally here.
  // Judged on the nets, not on the pin names of a wire's two ends: those
  // flagged a potentiometer wired with its power pins swapped, whose 10 kOhm
  // track sits between the rails and shorts nothing (velxio/velxio-prod#21).
  // Blocking error.
  const VCC_PIN_RE = /^(vcc|vdd|vcc_rail|5v|3v3|3\.3v)$/i;
  powerShort: for (const board of input.boards) {
    const supplyPins = new Set([
      ...(board.vccPinNames ?? []),
      ...(board.auxVolts !== undefined ? (board.auxPinNames ?? []) : []),
    ]);
    for (const wire of input.wires) {
      for (const end of [wire.start, wire.end]) {
        if (end.componentId === board.id && VCC_PIN_RE.test(end.pinName)) supplyPins.add(end.pinName);
      }
    }
    for (const pin of supplyPins) {
      if (pinNetMap.get(`${board.id}:${pin}`) !== '0') continue;
      errors.push({
        severity: 'error',
        code: 'power-short',
        message: powerShortMessage(input, board.id, pin),
      });
      break powerShort;
    }
  }

  // Two-terminal part shorted across itself: both terminals on the same net, so
  // it carries no voltage and has no effect on the circuit. Non-blocking hint.
  for (const comp of input.components) {
    const pins = twoTerminalPins(comp.metadataId);
    if (!pins) continue;
    const n0 = pinNetMap.get(`${comp.id}:${pins[0]}`) ?? (pins[0] === '−' ? pinNetMap.get(`${comp.id}:-`) : undefined);
    const n1 = pinNetMap.get(`${comp.id}:${pins[1]}`) ?? (pins[1] === '−' ? pinNetMap.get(`${comp.id}:-`) : undefined);
    if (n0 !== undefined && n1 !== undefined && n0 === n1) {
      warnings.push({
        severity: 'warning',
        code: 'shorted-component',
        componentId: comp.id,
        message: `${comp.metadataId} ${comp.id} has both terminals on the same node — it is shorted out and has no effect on the circuit.`,
      });
    }
  }

  // ── Audit rules (2026-07): unpowered nets / missing return path / relay
  //    coil voltage mismatch ────────────────────────────────────────────────
  // Graph-based, no solve — they fire even on circuits ngspice cannot solve.
  // All three are non-blocking warnings: the goal is that the user (and the
  // agent's pre-flight) SEE the fault, not a hard stop. Motivated by real
  // audited circuits the verifier previously blessed with zero findings:
  // a battery with only one pole wired, a MOSFET switching a rail nothing
  // powers, a 12 V-coil relay fed from 5 V, and "power" nets with no source.
  {
    const boardIds = new Set(input.boards.map((b) => b.id));
    const compById = new Map(input.components.map((c) => [c.id, c] as const));
    // Board kinds double as component metadataIds in some flows (gallery
    // sweeps, tests pass boards inside `components`): treat those components
    // as self-powered boards. Keyed by kind → logic voltage.
    const boardVccByKind = new Map<string, number>(
      Object.entries(BOARD_PIN_GROUPS)
        .filter(([kind]) => kind !== 'default')
        .map(([kind, group]) => [kind, group.vcc] as const),
    );
    // Canvas element type of the esp32 board — appears as a component
    // metadataId in the gallery flows.
    if (!boardVccByKind.has('esp32-devkit-v1')) {
      boardVccByKind.set('esp32-devkit-v1', boardVccByKind.get('esp32') ?? 3.3);
    }
    // Programmable custom chips are active, self-powered parts (their pins
    // drive) — never report them or their nets as unpowered.
    const isActiveChip = (metadataId: string): boolean => metadataId === 'custom-chip';
    const dcSourceIds = new Set(
      input.components.filter((c) => sourceInfo(c) !== null).map((c) => c.id),
    );

    const netOf = (entityId: string, pinName: string): string | undefined =>
      pinNetMap.get(`${entityId}:${pinName}`) ??
      (pinName === '−'
        ? pinNetMap.get(`${entityId}:-`)
        : pinName === '-'
          ? pinNetMap.get(`${entityId}:−`)
          : undefined);

    // Return-side nets: the canonical ground plus every net a discrete
    // source's negative terminal sits on. Everything in a circuit rides its
    // return net, so treating it as a conductor would merge unrelated
    // sub-circuits and mask dead branches — for POWER reachability these are
    // barriers, for RETURN reachability they are the highway.
    const NEG_PIN_NAMES = ['−', '-', 'GND'];
    const returnNets = new Set<string>(['0']);
    for (const src of input.components) {
      if (!dcSourceIds.has(src.id)) continue;
      for (const pinName of wiredPins.get(src.id) ?? []) {
        if (!NEG_PIN_NAMES.includes(pinName)) continue;
        const net = netOf(src.id, pinName);
        if (net) returnNets.add(net);
      }
    }

    // Which pins of a part conduct to each other internally. Most parts join
    // all their wired pins (over-approximating conduction keeps false
    // positives down); transistors only conduct through their channel (a
    // MOSFET gate does not power its drain), and a relay's coil is
    // galvanically isolated from its contacts.
    const conductionGroups = (metadataId: string, pins: string[]): string[][] => {
      if (/^mosfet-/.test(metadataId)) return [['D', 'S']];
      if (/^bjt-/.test(metadataId)) return [['C', 'E']];
      const relay = relayCoilOf(metadataId);
      if (relay) return [relay.coil, ...relay.contacts];
      return [pins];
    };

    // Region analysis: nets are nodes, entities join the nets their pins sit
    // on. `power: true` asks "which nets can a power source actually reach?"
    // (return nets don't bridge, sources don't conduct internally);
    // `power: false` asks "are these nets connected at all?" (everything
    // conducts — used for the return-path check).
    const buildRegions = (opts: { excludeId?: string; power: boolean }): UnionFind => {
      const uf2 = new UnionFind();
      const usable = (net: string | undefined): net is string =>
        net !== undefined && !(opts.power && returnNets.has(net));
      for (const [entityId, pins] of wiredPins) {
        if (entityId === opts.excludeId) continue;
        if (opts.power && dcSourceIds.has(entityId)) continue;
        const comp = compById.get(entityId);
        // Breadboard internal connectivity is already folded into the nets.
        if (comp && isBreadboard(comp.metadataId)) continue;
        // Channel-only conduction applies to POWER reachability (a MOSFET
        // gate cannot power the drain rail). For RETURN reachability every
        // pin joins: voltage-driven inputs (BJT base, MOSFET gate) are
        // legitimate signal sinks and must not read as broken loops.
        const groups = comp && opts.power
          ? conductionGroups(comp.metadataId, [...pins])
          : [[...pins]]; // boards and unknown entities conduct across all pins
        for (const group of groups) {
          let anchor: string | undefined;
          for (const pinName of group) {
            const net = netOf(entityId, pinName);
            if (!usable(net)) continue;
            uf2.add(net);
            if (anchor === undefined) anchor = net;
            else uf2.union(anchor, net);
          }
        }
      }
      // Wires join their endpoint nets (only length-modelled wires actually
      // split endpoints into two nets; for the rest this is a no-op union).
      for (const wire of input.wires) {
        const a = netOf(wire.start.componentId, wire.start.pinName);
        const b = netOf(wire.end.componentId, wire.end.pinName);
        if (usable(a) && usable(b)) {
          uf2.add(a);
          uf2.add(b);
          uf2.union(a, b);
        }
      }
      return uf2;
    };

    // Nets that genuinely inject power: discrete sources' positive terminals,
    // every non-ground board pin (GPIOs drive, supply pins supply), and the
    // shared VCC rail — but the rail only when a board actually defines it.
    // VCC-named component pins wired together WITHOUT any board form a
    // phantom rail that nothing powers (the audited "power net, no source").
    const positiveSourceNets = new Set<string>();
    const addEntitySourceNets = (entityId: string) => {
      for (const pinName of wiredPins.get(entityId) ?? []) {
        const net = netOf(entityId, pinName);
        if (net && !returnNets.has(net)) positiveSourceNets.add(net);
      }
    };
    for (const b of input.boards) addEntitySourceNets(b.id);
    for (const entityId of wiredPins.keys()) {
      // Endpoints belonging to no known component/board: be conservative and
      // treat them as power-capable rather than invent findings about them.
      if (!compById.has(entityId) && !boardIds.has(entityId)) addEntitySourceNets(entityId);
    }
    for (const c of input.components) {
      if (boardVccByKind.has(c.metadataId) || isActiveChip(c.metadataId)) {
        addEntitySourceNets(c.id);
      }
      const info = sourceInfo(c);
      if (!info) continue;
      for (const pinName of wiredPins.get(c.id) ?? []) {
        if (!info.posPins.includes(pinName)) continue;
        const net = netOf(c.id, pinName);
        if (net && !returnNets.has(net)) positiveSourceNets.add(net);
      }
    }
    const railDriven =
      input.boards.length > 0 || input.components.some((c) => boardVccByKind.has(c.metadataId));
    if (railDriven) {
      positiveSourceNets.add('vcc_rail');
      // Aux rails (VIN / 5V on 3.3 V boards, 3V3 on 5 V boards) are board
      // -driven positive supplies too — Rule A1 must see them as sources.
      for (const b of input.boards) {
        if (b.auxVolts !== undefined) positiveSourceNets.add(auxRailNetName(b.auxVolts));
      }
    }

    const skipForAudit = (c: BuildNetlistInput['components'][number]): boolean =>
      dcSourceIds.has(c.id) ||
      boardVccByKind.has(c.metadataId) ||
      isActiveChip(c.metadataId) ||
      isBreadboard(c.metadataId) ||
      c.metadataId.startsWith('instr-');

    const powerRegions = buildRegions({ power: true });
    const poweredRoots = new Set<string>();
    for (const net of positiveSourceNets) poweredRoots.add(powerRegions.find(net));

    // ── Rule A1: a power-input pin on a net no source reaches ─────────────
    // The part's own body must not bridge power onto its supply pin (a
    // sensor's VCC is not powered by its SDA), so each part is checked
    // against a region map built WITHOUT itself.
    const POWER_INPUT_PIN_RE = /^(vcc\d*|vdd|vin|v\+|avcc|coil\+)$/i;
    const flaggedUnpowered = new Set<string>();
    for (const comp of input.components) {
      if (skipForAudit(comp)) continue;
      const rated = new Set(COMPONENT_RATINGS[comp.metadataId]?.supplyPins.map((p) => p.name) ?? []);
      const pins = wiredPins.get(comp.id);
      if (!pins) continue;
      for (const pinName of pins) {
        if (!rated.has(pinName) && !POWER_INPUT_PIN_RE.test(pinName)) continue;
        const net = netOf(comp.id, pinName);
        if (!net || returnNets.has(net)) continue;
        const solo = buildRegions({ excludeId: comp.id, power: true });
        const root = solo.find(net);
        if ([...positiveSourceNets].some((s) => solo.find(s) === root)) continue;
        flaggedUnpowered.add(comp.id);
        warnings.push({
          severity: 'warning',
          code: 'unpowered-net',
          componentId: comp.id,
          message: `${comp.metadataId} ${comp.id} has its ${pinName} pin on a net with no power source — no battery, power supply, or board supply pin reaches that net, so the part stays unpowered. Wire the net to a real supply.`,
        });
        break; // one unpowered warning per part
      }
    }

    // ── Rule A2: whole sub-circuits no power source reaches ───────────────
    // Judged per conduction group so a relay whose contacts are fine still
    // reports its dead coil. One warning per stranded region, naming the
    // parts on it.
    const strandedByRoot = new Map<string, string[]>();
    for (const comp of input.components) {
      if (flaggedUnpowered.has(comp.id) || skipForAudit(comp)) continue;
      const pins = wiredPins.get(comp.id);
      if (!pins) continue;
      for (const group of conductionGroups(comp.metadataId, [...pins])) {
        const roots = new Set<string>();
        for (const pinName of group) {
          const net = netOf(comp.id, pinName);
          if (!net || returnNets.has(net)) continue; // ground pins don't count
          roots.add(powerRegions.find(net));
        }
        if (roots.size === 0) continue;
        if ([...roots].some((r) => poweredRoots.has(r))) continue;
        const anchor = [...roots][0]!;
        const list = strandedByRoot.get(anchor) ?? [];
        if (!list.includes(comp.id)) list.push(comp.id);
        strandedByRoot.set(anchor, list);
      }
    }
    for (const ids of strandedByRoot.values()) {
      const shown = ids
        .slice(0, 3)
        .map((id) => `${compById.get(id)?.metadataId ?? 'component'} ${id}`)
        .join(', ');
      const suffix = ids.length > 3 ? ` (+${ids.length - 3} more)` : '';
      warnings.push({
        severity: 'warning',
        code: 'unpowered-net',
        componentId: ids[0],
        message: `No power source reaches ${shown}${suffix} — that part of the circuit never connects to a battery, power supply, or board pin, so no current can flow through it.`,
      });
    }

    // ── Rule B: source without a return path ──────────────────────────────
    // Current needs a closed loop. A battery with a single pole wired, or a
    // source whose + side never reconnects to its − side, drives nothing —
    // the audited "floating battery" circuit ran with zero findings.
    for (const src of input.components) {
      const info = sourceInfo(src);
      if (!info) continue;
      const set = wiredPins.get(src.id);
      if (!set || set.size === 0) continue; // fully unwired — not a mistake yet
      const posPin = [...set].find((p) => info.posPins.includes(p));
      const negPin = [...set].find((p) => NEG_PIN_NAMES.includes(p));
      if (!posPin !== !negPin) {
        const wired = posPin ? 'positive (+)' : 'negative (−)';
        const missing = posPin ? 'negative (−)' : 'positive (+)';
        warnings.push({
          severity: 'warning',
          code: 'no-return-path',
          componentId: src.id,
          message: `${src.metadataId} ${src.id} has only its ${wired} terminal wired. Current needs a closed loop back into the ${missing} terminal — with it floating, no current can flow anywhere in this circuit.`,
        });
        continue;
      }
      if (!posPin || !negPin) continue;
      const posNet = netOf(src.id, posPin);
      const negNet = netOf(src.id, negPin);
      if (!posNet || !negNet || posNet === negNet) continue; // short: other rules
      const returnRegions = buildRegions({ excludeId: src.id, power: false });
      if (returnRegions.find(posNet) !== returnRegions.find(negNet)) {
        warnings.push({
          severity: 'warning',
          code: 'no-return-path',
          componentId: src.id,
          message: `Current leaving ${src.metadataId} ${src.id}'s ${posPin} terminal has no path back to its ${negPin} terminal — the loop never closes, so no current can flow. Check the return (GND) side of the circuit for a missing wire.`,
        });
      }
    }

    // ── Rule C: relay coil voltage vs the supply actually feeding it ──────
    // A 12 V-coil relay on a 5 V rail sits far below its 75% pull-in
    // threshold and never actuates (audited case); the reverse overdrives
    // and burns the coil. Compare coil_voltage against the nominal voltage
    // of the supply on the coil nets (falling back to the coil's power
    // region for coils fed through a switch or transistor).
    const dominantVcc =
      input.boards[0]?.vcc ??
      (() => {
        const bk = input.components.find((c) => boardVccByKind.has(c.metadataId));
        return bk ? boardVccByKind.get(bk.metadataId)! : 5;
      })();
    const nominalOnNets = (nets: ReadonlySet<string>): number | undefined => {
      let best: number | undefined;
      const consider = (v: number) => {
        if (Number.isFinite(v) && v > 0 && (best === undefined || v > best)) best = v;
      };
      if (nets.has('vcc_rail') && railDriven) consider(dominantVcc);
      // Aux rails carry their own nominal voltage (a relay coil fed from VIN
      // sees 5 V, not the board's 3.3 V logic rail).
      for (const b of input.boards) {
        if (b.auxVolts !== undefined && nets.has(auxRailNetName(b.auxVolts))) {
          consider(b.auxVolts);
        }
      }
      for (const c of input.components) {
        const info = sourceInfo(c);
        if (info) {
          for (const pinName of wiredPins.get(c.id) ?? []) {
            if (!info.posPins.includes(pinName)) continue;
            const net = netOf(c.id, pinName);
            if (net && !returnNets.has(net) && nets.has(net)) consider(info.volts);
          }
        }
        if (boardVccByKind.has(c.metadataId)) {
          for (const pinName of wiredPins.get(c.id) ?? []) {
            const net = netOf(c.id, pinName);
            if (net && !returnNets.has(net) && net !== 'vcc_rail' && nets.has(net)) {
              consider(boardVccByKind.get(c.metadataId)!);
            }
          }
        }
      }
      for (const b of input.boards) {
        for (const pinName of wiredPins.get(b.id) ?? []) {
          const net = netOf(b.id, pinName);
          if (!net || returnNets.has(net) || !nets.has(net)) continue;
          const state = b.pins[pinName];
          consider(state?.type === 'digital' ? state.v : b.vcc);
        }
      }
      return best;
    };
    for (const comp of input.components) {
      const relay = relayCoilOf(comp.metadataId);
      if (!relay) continue;
      const coilV = relay.voltageField ? Number(comp.properties[relay.voltageField] ?? relay.volts) : relay.volts;
      if (!Number.isFinite(coilV) || coilV <= 0) continue;
      const coilNets = new Set<string>();
      for (const pinName of relay.coil) {
        const net = netOf(comp.id, pinName);
        if (net && !returnNets.has(net)) coilNets.add(net);
      }
      if (coilNets.size === 0) continue;
      let supplyV = nominalOnNets(coilNets);
      if (supplyV === undefined) {
        const roots = new Set([...coilNets].map((n) => powerRegions.find(n)));
        const reachable = new Set<string>();
        for (const net of new Set(pinNetMap.values())) {
          if (!returnNets.has(net) && roots.has(powerRegions.find(net))) reachable.add(net);
        }
        supplyV = nominalOnNets(reachable);
      }
      if (supplyV === undefined) continue; // unpowered coil — Rule A covers it
      const coilField = relay.voltageField ? ` (${relay.voltageField} = ${coilV})` : '';
      // The contacts close only ABOVE the pull-in voltage (SW: v > Vt + Vh).
      if (supplyV <= coilV * RELAY_PULL_IN_FRACTION) {
        const pct = Math.round(RELAY_PULL_IN_FRACTION * 100);
        warnings.push({
          severity: 'warning',
          code: 'voltage-mismatch',
          componentId: comp.id,
          metric: supplyV,
          message: `Relay ${comp.id} has a ${formatVolts(coilV)} coil${coilField} but its coil is fed from a ${formatVolts(supplyV)} supply — under ${pct}% of its rating (${+(coilV * RELAY_PULL_IN_FRACTION).toFixed(2)} V), its must-operate voltage: a real relay is not guaranteed to pull in below it, and the simulated one does not. Use a relay with a ${formatVolts(supplyV)} coil, or feed the coil ${formatVolts(coilV)}.`,
        });
      } else if (supplyV > coilV * 1.5) {
        warnings.push({
          severity: 'warning',
          code: 'voltage-mismatch',
          componentId: comp.id,
          metric: supplyV,
          message: `Relay ${comp.id} has a ${formatVolts(coilV)} coil${coilField} but its coil is fed from ${formatVolts(supplyV)} — far above its rating. A real coil would overheat and burn out; use a ${formatVolts(supplyV)}-rated coil or the matching ${formatVolts(coilV)} supply.`,
        });
      }
    }
  }

  let solve: ElectricalSolveResult | undefined;
  try {
    const cooked = await runSpice(netlist);
    // Re-shape into the same flat dictionaries that the live store uses.
    const nodeVoltages: Record<string, number> = { '0': 0 };
    const branchCurrents: Record<string, number> = {};
    for (const name of cooked.variableNames) {
      if (name.startsWith('v(')) {
        const v = cooked.dcValue(name);
        if (Number.isFinite(v)) nodeVoltages[name.slice(2, -1)] = v;
      } else if (name.startsWith('i(')) {
        const v = cooked.dcValue(name);
        const key = name.slice(2, -1);
        if (Number.isFinite(v)) branchCurrents[key] = v;
        else nonFiniteBranches.add(key);
      }
    }
    solve = {
      nodeVoltages,
      branchCurrents,
      converged: true,
      error: null,
      solveMs: 0,
      submittedNetlist: netlist,
      pinNetMap: new Map(),
      analysisMode: 'op',
    };
  } catch (err) {
    warnings.push({
      severity: 'warning',
      code: 'solver-failed',
      message: `Circuit solver could not converge (${
        err instanceof Error ? err.message : String(err)
      }). Pre-flight checks were skipped.`,
    });
    return { errors, warnings, componentsChecked: 0, solve };
  }

  const branchCurrents = solve.branchCurrents;

  // ── Rule 1: short circuit / power source overload ──────────────────────
  // Every voltage source (battery / signal-generator / power-supply) emits
  // a branch current `i(v_<id>)`. SPICE convention: V-source's current is
  // measured + → − INTERNALLY, so external current draw is the absolute
  // value.
  //
  // power-supply components carry a per-instance `currentLimit` property
  // that overrides the global short-circuit threshold. The supply's model
  // (componentToSpice) holds its voltage up to that limit and then holds the
  // current, so a supply asked for more sits AT the limit: the reading is
  // the limit plus a hair (setpoint / gain), or a hair under it from the
  // solver's tolerance. Flag it from 0.1 % under the limit (#96).
  const sourceComponents = input.components.filter((c) =>
    /^(battery|signal-generator|power-supply)/.test(c.metadataId),
  );
  for (const src of sourceComponents) {
    // A non-finite source current means ngspice could not find a stable
    // operating point — treat it as a blocking "cannot emulate" fault
    // rather than waving the circuit through as 0 A.
    if (nonFiniteBranches.has(`v_${src.id}`)) {
      errors.push({
        severity: 'error',
        code: 'unstable-solve',
        componentId: src.id,
        message: `Could not solve a stable current for ${src.metadataId} ${src.id} — the circuit has no stable operating point. This usually means a short circuit, or a part driven with no current limit (for example an LED with no series resistor). Check the wiring or add a series resistor.`,
      });
      continue;
    }
    const i = Math.abs(branchCurrents[`v_${src.id}`] ?? 0);
    const isPsu = src.metadataId === 'power-supply';
    // The limit the netlist was built with: "500m" is 0.5 A, never under the model's floor.
    const threshold = isPsu
      ? Math.max(MIN_SUPPLY_LIMIT_A, parseValueWithUnits(src.properties?.currentLimit, config.shortCircuitAmps))
      : config.shortCircuitAmps;
    if (isPsu ? i >= threshold * (1 - 1e-3) : i >= threshold) {
      errors.push({
        severity: 'error',
        code: isPsu ? 'source-overload' : 'short-circuit',
        componentId: src.id,
        message: isPsu
          ? `Power supply ${src.id} is at its ${formatAmps(threshold)} current limit: the load asks for more, so the supply holds ${formatAmps(i)} and lets its voltage drop (constant current). Raise the currentLimit or add more series resistance to the load.`
          : `Possible short circuit — ${src.metadataId} ${src.id} is delivering ${formatAmps(i)} (threshold ${formatAmps(threshold)}). Check for power tied directly to GND.`,
        metric: i,
      });
    }
  }

  // ── Rule 2: LED forward current above absolute max ─────────────────────
  // Every LED emits a 0V sense source: `V_<id>_sense`. The branch current of
  // that source is the LED forward current.
  const leds = input.components.filter((c) => c.metadataId === 'led');
  for (const led of leds) {
    if (nonFiniteBranches.has(`v_${led.id}_sense`)) {
      errors.push({
        severity: 'error',
        code: 'unstable-solve',
        componentId: led.id,
        message: `LED ${led.id} could not be solved — its forward current has no stable value. This almost always means the LED is wired with no series resistor (a near-short across the supply). Add a series resistor between the supply and the LED.`,
      });
      continue;
    }
    const forward = branchCurrents[`v_${led.id}_sense`] ?? 0;
    const i = Math.abs(forward);
    if (i > config.ledMaxAmps) {
      errors.push({
        severity: 'error',
        code: 'led-overcurrent',
        componentId: led.id,
        // Past LED_UNLIMITED_AMPS the figure means nothing: an ideal source
        // (the pre-flight's GPIO, a bench supply) across a bare LED solves at
        // trillions of amperes (velxio/velxio-prod#21).
        message:
          i > LED_UNLIMITED_AMPS
            ? `LED ${led.id} has nothing limiting its current (no series resistor) — a real LED would burn out at once. Add a series resistor.`
            : `LED ${led.id} is carrying ${formatAmps(i)} — above the 20 mA absolute maximum. Add or increase the series resistor.`,
        metric: i,
      });
    } else if (i < config.ledMinAmps) {
      // Too little to see, for one of three reasons (velxio/velxio-prod#134).
      // An LED held off on purpose (a comparator's low output, an off
      // transistor, an active-low LED whose pin the check drives HIGH, an
      // open switch or relay contact) conducts leakage only, picoamperes to
      // a few nanoamperes: that is the circuit working, and a warning there
      // read as a wiring fault. One wired backwards conducts leakage too, but
      // its cathode sits above its anode. One starved by megaohms in series
      // conducts forward, a tenth of a microampere and up.
      const pinV = (pin: string): number | undefined => {
        const net = pinNetMap.get(`${led.id}:${pin}`);
        if (net === undefined) return undefined;
        const v = net === '0' ? 0 : solve!.nodeVoltages[net];
        return Number.isFinite(v) ? v : undefined;
      };
      const anode = pinV('A');
      const cathode = pinV('C');
      const bias = anode !== undefined && cathode !== undefined ? anode - cathode : undefined;
      if (bias !== undefined && bias < -LED_REVERSE_HINT_VOLTS) {
        warnings.push({
          severity: 'warning',
          code: 'led-reverse-biased',
          componentId: led.id,
          message:
            `LED ${led.id} is reverse-biased by ${formatVolts(-bias)}: its cathode (C) is above its anode (A), ` +
            `so it stays dark. If it should light, it is wired backwards; swap its pins.` +
            (-bias > LED_REVERSE_RATED_VOLTS
              ? ` That is also more than the ${LED_REVERSE_RATED_VOLTS} V most LEDs withstand backwards.`
              : ''),
          metric: bias,
        });
      } else if (forward >= config.ledOffAmps) {
        warnings.push({
          severity: 'warning',
          code: 'led-no-current',
          componentId: led.id,
          message:
            `LED ${led.id} carries only ${formatAmps(i)}: far too little to light visibly. Something in series ` +
            `with it limits the current; check the value of its series resistor.`,
          metric: i,
        });
      }
    }
  }

  // ── Rule 3: resistor power above its rating ────────────────────────────
  // Resistors don't have a built-in sense source, so we recover their
  // current from the voltage drop across their two terminals and the
  // resistance value. Pin → net resolution piggy-backs on the netlist
  // text via a quick scan of the emitted R_<id> card.
  const resistorPattern = /^R_(\S+)\s+(\S+)\s+(\S+)\s+(\S+)/gm;
  let m: RegExpExecArray | null;
  while ((m = resistorPattern.exec(netlist)) !== null) {
    const [, id, n1, n2, valStr] = m;
    // Skip the sense / internal helpers (e.g. R_<comp>_sense).
    if (id.endsWith('_sense') || id.endsWith('_load') || id.endsWith('_esr')) continue;
    const comp = input.components.find((c) => c.id === id);
    if (!comp || comp.metadataId !== 'resistor') continue;
    const R = parseResistance(valStr);
    if (!Number.isFinite(R) || R <= 0) continue;
    const v1 = solve.nodeVoltages[n1] ?? 0;
    const v2 = solve.nodeVoltages[n2] ?? 0;
    const power = Math.pow(v1 - v2, 2) / R;
    const rating =
      typeof comp.properties.power === 'number'
        ? (comp.properties.power as number)
        : config.resistorMaxWatts;
    if (power > rating) {
      // Severity 'warning' (not 'error'): SPICE doesn't physically burn the
      // part out, and many teaching-circuit examples deliberately use a
      // small fixed load resistor across higher rails for clarity. We
      // surface it as a non-blocking hint so the user knows their physical
      // build needs a beefier resistor, but they can still click Run.
      warnings.push({
        severity: 'warning',
        code: 'resistor-overpower',
        componentId: id,
        message: `Resistor ${id} (${formatResistance(R)}) is dissipating ${formatPower(
          power,
        )} — above the ${formatPower(rating)} rating. A real ${formatResistance(R)} resistor at this current would overheat; pick a higher-power part or larger resistance.`,
        metric: power,
      });
    }
  }

  // ── Rule 4: over-voltage on a rated supply pin ─────────────────────────
  // Components with a rated input voltage (sensors, displays, NeoPixels, …)
  // warn when their supply pin carries more than the datasheet absolute
  // maximum — the "fed too much voltage" mistake (e.g. a 3.3 V module wired to
  // a 9 V battery). Non-blocking: the solve is still meaningful, but the real
  // part would be damaged, so we surface it and flag that this operating point
  // isn't emulated accurately. (Boards aren't checked yet — BoardForSpice
  // doesn't carry its boardKind; that's a follow-up.)
  for (const comp of input.components) {
    const rating = COMPONENT_RATINGS[comp.metadataId];
    if (!rating) continue;
    // Ground reference: first wired gnd pin, else circuit ground (0 V).
    let gndV = 0;
    for (const g of rating.gndPins) {
      const gnet = pinNetMap.get(`${comp.id}:${g}`);
      if (gnet !== undefined) {
        gndV = gnet === '0' ? 0 : (solve.nodeVoltages[gnet] ?? 0);
        break;
      }
    }
    for (const sp of rating.supplyPins) {
      const net = pinNetMap.get(`${comp.id}:${sp.name}`);
      if (net === undefined || net === '0') continue; // pin not wired / tied to GND
      const sv = solve.nodeVoltages[net];
      if (sv === undefined || !Number.isFinite(sv)) continue; // net floating / unsolved
      const v = Math.abs(sv - gndV);
      if (v > sp.absMaxVoltage) {
        warnings.push({
          severity: 'warning',
          code: 'over-voltage',
          componentId: comp.id,
          message: `${rating.label} ${comp.id} is seeing ${formatVolts(v)} on its ${sp.name} pin — above its ${formatVolts(
            sp.absMaxVoltage,
          )} absolute maximum. Real hardware would likely be damaged; this voltage is not emulated accurately. Use a level shifter or the correct supply voltage.`,
          metric: v,
        });
        break; // one over-voltage warning per part is enough
      }
    }
  }

  // ── Rule 6: electrolytic capacitor over-voltage / reverse polarity ─────
  // Electrolytic caps have a voltage rating (over it they vent / burst) and a
  // polarity (reverse-biasing destroys them). Their +/- pins are normal nets,
  // so the DC voltage across them is read straight from the solve.
  for (const c of input.components) {
    if (!isElectrolyticCap(c.metadataId)) continue;
    const posNet = pinNetMap.get(`${c.id}:+`);
    const negNet = pinNetMap.get(`${c.id}:−`) ?? pinNetMap.get(`${c.id}:-`);
    if (posNet === undefined || negNet === undefined) continue; // not fully wired
    const vPos = posNet === '0' ? 0 : solve.nodeVoltages[posNet];
    const vNeg = negNet === '0' ? 0 : solve.nodeVoltages[negNet];
    if (vPos === undefined || vNeg === undefined || !Number.isFinite(vPos) || !Number.isFinite(vNeg)) {
      continue; // a terminal net is floating / unsolved
    }
    const v = vPos - vNeg;
    const rating = parseVolts(c.properties.voltage) ?? 25;
    if (v > rating) {
      warnings.push({
        severity: 'warning',
        code: 'over-voltage',
        componentId: c.id,
        message: `Electrolytic capacitor ${c.id} has ${formatVolts(v)} across it — above its ${formatVolts(
          rating,
        )} rating. A real capacitor would vent or burst; use a higher-voltage part.`,
        metric: v,
      });
    } else if (v < -0.5) {
      warnings.push({
        severity: 'warning',
        code: 'reverse-polarity',
        componentId: c.id,
        message: `Electrolytic capacitor ${c.id} is reverse-biased (${formatVolts(
          Math.abs(v),
        )} backwards). Polarized capacitors are destroyed when connected backwards — swap its + and - terminals.`,
        metric: v,
      });
    }
  }

  return {
    errors,
    warnings,
    componentsChecked: input.components.length,
    solve,
  };
}

/** Nominal positive-output voltage + positive pin names of a power source. */
function sourceInfo(
  comp: BuildNetlistInput['components'][number],
): { posPins: string[]; volts: number } | null {
  const id = comp.metadataId;
  if (id === 'battery-9v') return { posPins: ['+'], volts: 9 };
  if (id === 'battery-aa') return { posPins: ['+'], volts: 1.5 };
  if (id === 'battery-coin-cell') return { posPins: ['+'], volts: 3 };
  if (id === 'power-supply') {
    return { posPins: ['+', 'SIG', 'VCC'], volts: Math.abs(Number(comp.properties.voltage ?? 5)) };
  }
  if (id === 'signal-generator') {
    const off = Number(comp.properties.offset ?? 0);
    const amp = String(comp.properties.waveform ?? 'sine').toLowerCase() === 'dc'
      ? 0
      : Number(comp.properties.amplitude ?? 0);
    return { posPins: ['SIG', '+'], volts: Math.abs(off) + Math.abs(amp) };
  }
  return null;
}

function isElectrolyticCap(metadataId: string): boolean {
  return metadataId === 'capacitor-electrolytic' || metadataId.startsWith('cap-elec');
}

/** The two terminal pin names of a 2-terminal part, or null if not 2-terminal. */
function twoTerminalPins(id: string): [string, string] | null {
  if (id === 'capacitor-electrolytic' || id.startsWith('cap-elec')) return ['+', '−'];
  if (
    id === 'resistor' ||
    id.startsWith('resistor-') ||
    id === 'capacitor' ||
    (id.startsWith('cap-') && !id.startsWith('cap-elec')) ||
    id === 'inductor'
  ) {
    return ['1', '2'];
  }
  if (id === 'analog-resistor' || id === 'analog-capacitor' || id === 'analog-inductor') {
    return ['A', 'B'];
  }
  if (id === 'led' || id === 'diode' || id.startsWith('diode-') || id.startsWith('zener-')) {
    return ['A', 'C'];
  }
  return null;
}

/** Parse a voltage rating like '25', '25V', '6.3' → volts (null if unparseable). */
function parseVolts(raw: unknown): number | null {
  if (raw === undefined || raw === null) return null;
  const m = /^\s*([0-9]*\.?[0-9]+)/.exec(String(raw));
  return m ? parseFloat(m[1]!) : null;
}

// ── Formatting helpers ────────────────────────────────────────────────────

function formatAmps(a: number): string {
  if (a >= 1) return `${a.toFixed(2)} A`;
  if (a >= 1e-3) return `${(a * 1e3).toFixed(1)} mA`;
  if (a >= 1e-6) return `${(a * 1e6).toFixed(1)} µA`;
  return `${a.toExponential(2)} A`;
}

function formatVolts(v: number): string {
  if (v >= 1) return `${v.toFixed(1)} V`;
  if (v >= 1e-3) return `${(v * 1e3).toFixed(0)} mV`;
  return `${v.toExponential(2)} V`;
}

function formatPower(w: number): string {
  if (w >= 1) return `${w.toFixed(2)} W`;
  return `${(w * 1e3).toFixed(0)} mW`;
}

function formatResistance(r: number): string {
  if (r >= 1e6) return `${(r / 1e6).toFixed(1)} MΩ`;
  if (r >= 1e3) return `${(r / 1e3).toFixed(1)} kΩ`;
  return `${r.toFixed(0)} Ω`;
}

/** Parse `'10k'`, `'2.2K'`, `'4.7M'`, `'470'` into ohms. */
function parseResistance(raw: string): number {
  const s = raw.trim();
  const m = /^([-+]?[0-9]*\.?[0-9]+)([kKmMgG]?)/.exec(s);
  if (!m) return NaN;
  const base = parseFloat(m[1]);
  const suffix = m[2];
  const mult =
    suffix === 'k' || suffix === 'K' ? 1e3 : suffix === 'M' ? 1e6 : suffix === 'g' || suffix === 'G' ? 1e9 : suffix === 'm' ? 1e-3 : 1;
  return base * mult;
}
