/**
 * What a transistor may carry, checked against a live solve.
 *
 * A student switches a motor or a relay coil with a BC547 and wonders why the
 * real part gets hot: it is rated for 100 mA, the coil draws 300 mA. The
 * pre-flight verifier cannot see that (it needs the actual run), so the runtime
 * monitor feeds each solve in here. Nothing is burnt; the findings are
 * warnings in the "Circuit check" console.
 *
 * Ratings are the absolute maximum values of the datasheets, at 25 degrees C:
 *   - BC547 / BC557: 100 mA, VCEO 45 V, Ptot 500 mW (NXP/Philips, onsemi).
 *   - 2N2222A: VCEO 40 V; the continuous collector current is 600 mA in the
 *     TO-92 datasheets (onsemi PN2222A) and 800 mA in the metal-can ones
 *     (Philips, ST). The lower value is used, Ptot 500 mW (Philips).
 *   - 2N3906: 200 mA, VCEO 40 V, Ptot 625 mW (onsemi/Fairchild).
 *   - 2N3055: 15 A, VCEO 60 V (onsemi, ST). Its 115 W is a case-temperature
 *     figure that needs a heat sink, so power is not checked for it.
 *   - 2N7000: 200 mA, 60 V, +-20 V gate, 350 mW (onsemi/Motorola).
 *   - IRF540: 28 A, 100 V, +-20 V gate (Vishay; the IRF540N is 33 A).
 *   - IRF9540: 19 A, 100 V, +-20 V gate (Vishay/Intersil; the IRF9540N is 23 A).
 *   - FQP27P06: 27 A, 60 V, +-25 V gate (onsemi).
 * Power parts (TO-220, TO-3) have only a case-temperature power rating, so no
 * power check for them either. Where datasheets differ, the lower value wins.
 */
import { sanitizeSpiceId } from '../spice/NetlistBuilder';

export interface TransistorRating {
  label: string;
  kind: 'bjt' | 'mosfet';
  /** Continuous collector / drain current, A. */
  maxI: number;
  /** Collector-emitter (VCEO) or drain-source voltage, V. */
  maxVce: number;
  /** Gate-source voltage, V (MOSFETs). */
  maxVgs?: number;
  /** Total power at ambient, W; omitted for parts rated at case temperature only. */
  maxP?: number;
}

export const TRANSISTOR_RATINGS: Record<string, TransistorRating> = {
  'bjt-2n2222': { label: '2N2222', kind: 'bjt', maxI: 0.6, maxVce: 40, maxP: 0.5 },
  'bjt-bc547': { label: 'BC547', kind: 'bjt', maxI: 0.1, maxVce: 45, maxP: 0.5 },
  'bjt-bc557': { label: 'BC557', kind: 'bjt', maxI: 0.1, maxVce: 45, maxP: 0.5 },
  'bjt-2n3906': { label: '2N3906', kind: 'bjt', maxI: 0.2, maxVce: 40, maxP: 0.625 },
  'bjt-2n3055': { label: '2N3055', kind: 'bjt', maxI: 15, maxVce: 60 },
  'mosfet-2n7000': { label: '2N7000', kind: 'mosfet', maxI: 0.2, maxVce: 60, maxVgs: 20, maxP: 0.35 },
  'mosfet-irf540': { label: 'IRF540', kind: 'mosfet', maxI: 28, maxVce: 100, maxVgs: 20 },
  'mosfet-irf9540': { label: 'IRF9540', kind: 'mosfet', maxI: 19, maxVce: 100, maxVgs: 20 },
  'mosfet-fqp27p06': { label: 'FQP27P06', kind: 'mosfet', maxI: 27, maxVce: 60, maxVgs: 25 },
};

export interface TransistorFinding {
  componentId: string;
  kind: 'transistor-current' | 'transistor-voltage' | 'transistor-gate' | 'transistor-power';
  severity: 'warning' | 'error';
  value: number;
  message: string;
}

/**
 * Voltage checks fire a hair below the limit: the MOSFET models clamp the drain
 * at their breakdown voltage, so a drain "at" 60 V is a drain that tried to go higher.
 */
const VOLTAGE_MARGIN = 0.98;

const fmtI = (a: number) => (Math.abs(a) < 1 ? `${(Math.abs(a) * 1000).toFixed(0)} mA` : `${Math.abs(a).toFixed(1)} A`);

/**
 * `branchCurrents` is keyed by lower-case source name; the collector / drain
 * current is read from the zero-volt sense source `V_<id>_isense` the SPICE
 * mapper puts in series with that terminal.
 */
export function transistorFindings(
  components: ReadonlyArray<{ id: string; metadataId: string }>,
  nodeVoltages: Readonly<Record<string, number>>,
  branchCurrents: Readonly<Record<string, number>>,
  pinNetMap: ReadonlyMap<string, string>,
): TransistorFinding[] {
  const out: TransistorFinding[] = [];
  for (const comp of components) {
    const rating = TRANSISTOR_RATINGS[comp.metadataId];
    if (!rating) continue;
    const [pc, pg, ps] = rating.kind === 'bjt' ? ['C', 'B', 'E'] : ['D', 'G', 'S'];
    const netV = (pin: string): number | undefined => {
      const net = pinNetMap.get(`${comp.id}:${pin}`);
      if (net === undefined) return undefined;
      if (net === '0') return 0;
      const v = nodeVoltages[net];
      return Number.isFinite(v) ? v : undefined;
    };
    const vc = netV(pc!);
    const vs = netV(ps!);
    const vg = netV(pg!);
    const iRaw = branchCurrents[`v_${sanitizeSpiceId(comp.id)}_isense`.toLowerCase()];
    const i = iRaw !== undefined && Number.isFinite(iRaw) ? Math.abs(iRaw) : undefined;
    const name = `${rating.label} ${comp.id}`;

    if (i !== undefined && i > rating.maxI) {
      out.push({
        componentId: comp.id, kind: 'transistor-current', severity: 'error', value: i,
        message:
          `${name} führt ${fmtI(i)}, erlaubt sind höchstens ${fmtI(rating.maxI)}. ` +
          `Ein echter Transistor wird dabei zu heiß oder geht kaputt: größere Last-Vorwiderstände ` +
          `oder einen stärkeren Transistor nehmen.`,
      });
    }
    if (vc !== undefined && vs !== undefined) {
      const vce = Math.abs(vc - vs);
      if (vce > rating.maxVce * VOLTAGE_MARGIN) {
        out.push({
          componentId: comp.id, kind: 'transistor-voltage', severity: 'error', value: vce,
          message:
            `${name} liegt mit ${vce.toFixed(1)} V zwischen ${rating.kind === 'bjt' ? 'Kollektor und Emitter' : 'Drain und Source'}, ` +
            `erlaubt sind ${rating.maxVce} V. Bei Spulen und Motoren hilft eine Freilaufdiode.`,
        });
      }
      if (rating.maxP !== undefined && i !== undefined && vce * i > rating.maxP) {
        out.push({
          componentId: comp.id, kind: 'transistor-power', severity: 'error', value: vce * i,
          message:
            `${name} setzt ${(vce * i).toFixed(2)} W um, erlaubt sind etwa ${rating.maxP} W. ` +
            `Als Schalter sollte er voll durchgesteuert sein (kleine Spannung über ihm).`,
        });
      }
    }
    if (rating.maxVgs !== undefined && vg !== undefined && vs !== undefined) {
      const vgs = Math.abs(vg - vs);
      if (vgs > rating.maxVgs) {
        out.push({
          componentId: comp.id, kind: 'transistor-gate', severity: 'error', value: vgs,
          message:
            `Am Gate von ${name} liegen ${vgs.toFixed(1)} V gegenüber Source, erlaubt sind ±${rating.maxVgs} V. ` +
            `Das Gateoxid kann durchschlagen.`,
        });
      }
    }
  }
  return out;
}
