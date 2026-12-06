/**
 * What a board's GPIO pins may carry, checked against a live solve.
 *
 * Two mistakes a student makes again and again, and the pre-flight verifier
 * cannot see them because it needs the run's actual pin levels:
 *
 *   - a pin loaded with too much current (an LED without a series resistor,
 *     a motor on a pin, a short from a HIGH pin to GND), and
 *   - a 3.3 V board's pin wired to a 5 V net (an Arduino output or the 5 V
 *     rail into an ESP32 or Pico input).
 *
 * Pure: the runtime monitor (parts/runtimeBurnout) feeds in each solve.
 *
 * Limits, looked up in the datasheets:
 *   - ATmega328P / ATtiny85: 20 mA is where the output levels are specified,
 *     40 mA is the absolute maximum per I/O pin, 200 mA through VCC / GND.
 *   - ESP32: Espressif lists 40 mA typical source current per pin at the
 *     strongest drive setting (DC characteristics, Table 5-3), and the
 *     default drive setting (about 20 mA) is the figure to stay at. The
 *     datasheet gives no absolute maximum per pin (only 1200 mA for all
 *     pins together), so 40 mA is the limit used. Input: VIH up to VDD + 0.3 V,
 *     so 3.6 V at 3.3 V.
 *   - RP2040: the pad drives 2, 4 (reset default), 8 or 12 mA; 12 mA is the
 *     strongest setting. Absolute maximum voltage at a pin is IOVDD + 0.5 V,
 *     so 3.8 V at 3.3 V (datasheet 5.2.3.1).
 * A board kind without an entry is not checked.
 */
import type { BoardKind } from '../../types/board';
import { BOARD_PIN_GROUPS } from '../spice/boardPinGroups';
import { sanitizeSpiceId } from '../spice/NetlistBuilder';

export interface GpioLimits {
  chip: string;
  /** Current above which a pin is outside what it is specified for, A. */
  ratedA: number;
  /** Absolute maximum per pin, A; undefined when only the rated limit is checked. */
  absMaxA?: number;
  /** Absolute maximum through all VCC or all GND pins, A. */
  supplyMaxA?: number;
  /** Highest input voltage the pins take without damage, V. */
  maxInputV: number;
}

const AVR: GpioLimits = { chip: 'ATmega328P', ratedA: 0.02, absMaxA: 0.04, supplyMaxA: 0.2, maxInputV: 5.5 };
const ATTINY: GpioLimits = { chip: 'ATtiny85', ratedA: 0.02, absMaxA: 0.04, supplyMaxA: 0.2, maxInputV: 5.5 };
const ESP32: GpioLimits = { chip: 'ESP32', ratedA: 0.02, absMaxA: 0.04, maxInputV: 3.6 };
const RP2040: GpioLimits = { chip: 'RP2040', ratedA: 0.012, maxInputV: 3.8 };

export function gpioLimitsFor(boardKind: string): GpioLimits | undefined {
  if (boardKind === 'attiny85') return ATTINY;
  if (/esp32/.test(boardKind) || boardKind === 'wemos-lolin32-lite') return ESP32;
  if (boardKind.startsWith('arduino-')) return AVR; // Uno, Nano, Mega
  if (boardKind === 'raspberry-pi-pico' || boardKind === 'pi-pico-w') return RP2040;
  return undefined;
}

export interface GpioFinding {
  boardId: string;
  /** The pin, or undefined for a total through VCC or GND. */
  pinName?: string;
  kind: 'pin-current' | 'supply-current' | 'over-voltage';
  severity: 'warning' | 'error';
  /** Amps (current findings) or volts (over-voltage). */
  value: number;
  message: string;
}

const mA = (a: number) => `${(Math.abs(a) * 1000).toFixed(1)} mA`;

function nonIoPins(boardKind: string): Set<string> {
  const g = BOARD_PIN_GROUPS[boardKind as BoardKind] ?? BOARD_PIN_GROUPS.default;
  return new Set([...g.gnd, ...g.vcc_pins, ...(g.aux?.pins ?? [])]);
}

/**
 * Current findings. `branchCurrents` is keyed by lower-case source name, the
 * shape the solver publishes; SPICE counts a branch current into the source's
 * + node, so a pin that sources current into its load reads negative.
 */
export function pinCurrentFindings(
  boards: ReadonlyArray<{ id: string; boardKind: string }>,
  branchCurrents: Readonly<Record<string, number>>,
  pinNetMap: ReadonlyMap<string, string>,
): GpioFinding[] {
  const out: GpioFinding[] = [];
  for (const board of boards) {
    const lim = gpioLimitsFor(board.boardKind);
    if (!lim) continue;
    const skip = nonIoPins(board.boardKind);
    const prefix = `${board.id}:`;
    let sourced = 0;
    let sunk = 0;
    for (const key of pinNetMap.keys()) {
      if (!key.startsWith(prefix)) continue;
      const pinName = key.slice(prefix.length);
      if (skip.has(pinName)) continue;
      const branch = branchCurrents[`v_${sanitizeSpiceId(board.id)}_${sanitizeSpiceId(pinName)}`.toLowerCase()];
      if (branch === undefined || !Number.isFinite(branch)) continue;
      const amps = -branch;
      if (amps > 0) sourced += amps;
      else sunk -= amps;
      const size = Math.abs(amps);
      if (size <= lim.ratedA) continue;
      const way = amps > 0 ? 'liefert' : 'zieht';
      if (lim.absMaxA !== undefined && size > lim.absMaxA) {
        out.push({
          boardId: board.id, pinName, kind: 'pin-current', severity: 'error', value: amps,
          message:
            `Pin ${pinName} (${board.id}) ${way} ${mA(amps)}, mehr als die ${mA(lim.absMaxA)} ` +
            `Grenzwert des ${lim.chip} pro Pin: ein echtes Board kann dabei kaputtgehen. ` +
            `Setze einen Vorwiderstand ein oder schalte die Last über einen Transistor.`,
        });
      } else {
        out.push({
          boardId: board.id, pinName, kind: 'pin-current', severity: 'warning', value: amps,
          message:
            `Pin ${pinName} (${board.id}) ${way} ${mA(amps)}, mehr als die ${mA(lim.ratedA)}, ` +
            `für die der ${lim.chip} ausgelegt ist. Ein größerer Vorwiderstand hält ihn darunter.`,
        });
      }
    }
    if (lim.supplyMaxA !== undefined) {
      for (const [total, rail] of [[sourced, 'VCC'], [sunk, 'GND']] as const) {
        if (total <= lim.supplyMaxA) continue;
        out.push({
          boardId: board.id, kind: 'supply-current', severity: 'error',
          value: rail === 'VCC' ? total : -total,
          message:
            `Die Pins von ${board.id} ${rail === 'VCC' ? 'liefern' : 'ziehen'} zusammen ${mA(total)}, ` +
            `mehr als die ${mA(lim.supplyMaxA)}, die die ${rail}-Pins des ${lim.chip} führen dürfen. ` +
            `Schalte einen Teil der Lasten über Transistoren.`,
        });
      }
    }
  }
  return out;
}

/**
 * Over-voltage findings: an I/O pin whose net sits above what the chip takes.
 * Only pins the solve placed on a net are looked at; supply pins are skipped.
 */
export function gpioOverVoltageFindings(
  boards: ReadonlyArray<{ id: string; boardKind: string }>,
  nodeVoltages: Readonly<Record<string, number>>,
  pinNetMap: ReadonlyMap<string, string>,
): GpioFinding[] {
  const out: GpioFinding[] = [];
  for (const board of boards) {
    const lim = gpioLimitsFor(board.boardKind);
    if (!lim) continue;
    const skip = nonIoPins(board.boardKind);
    const prefix = `${board.id}:`;
    for (const [key, net] of pinNetMap) {
      if (!key.startsWith(prefix)) continue;
      const pinName = key.slice(prefix.length);
      if (skip.has(pinName)) continue;
      if (net === '0') continue;
      const v = nodeVoltages[net];
      if (v === undefined || !Number.isFinite(v) || v <= lim.maxInputV) continue;
      out.push({
        boardId: board.id, pinName, kind: 'over-voltage', severity: 'error', value: v,
        message:
          `Pin ${pinName} (${board.id}) liegt an ${v.toFixed(1)} V. Der ${lim.chip} verträgt an seinen ` +
          `Pins höchstens etwa ${lim.maxInputV.toFixed(1)} V, ein echtes Board kann dabei kaputtgehen. ` +
          `Nutze einen Spannungsteiler oder einen Pegelwandler.`,
      });
    }
  }
  return out;
}
