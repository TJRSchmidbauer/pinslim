import { describe, it, expect } from 'vitest';
import { buildNetlist } from '../simulation/spice/NetlistBuilder';
import { BOARD_PIN_GROUPS } from '../simulation/spice/boardPinGroups';
import { TRANSISTOR_RATINGS, transistorFindings } from '../simulation/verify/transistorLimits';
import type { BoardForSpice, BuildNetlistInput } from '../simulation/spice/types';
import { runNetlist } from './helpers/testSolver';

const wire = (id: string, a: [string, string], b: [string, string]): BuildNetlistInput['wires'][number] => ({
  id, start: { componentId: a[0], pinName: a[1] }, end: { componentId: b[0], pinName: b[1] },
});

function uno(pins: BoardForSpice['pins']): BoardForSpice {
  const g = BOARD_PIN_GROUPS['arduino-uno']!;
  return {
    id: 'uno', boardKind: 'arduino-uno', vcc: g.vcc, pins,
    groundPinNames: g.gnd, vccPinNames: g.vcc_pins, auxPinNames: g.aux?.pins, auxVolts: g.aux?.volts,
  };
}

async function solveBjt(partId: string, loadOhms: string) {
  const input: Omit<BuildNetlistInput, 'analysis'> = {
    components: [
      { id: 'q1', metadataId: partId, properties: {} },
      { id: 'rc', metadataId: 'resistor', properties: { value: loadOhms } },
      { id: 'rb', metadataId: 'resistor', properties: { value: '1000' } },
    ],
    wires: [
      wire('w1', ['uno', '8'], ['rc', '1']), wire('w2', ['rc', '2'], ['q1', 'C']),
      wire('w3', ['uno', '9'], ['rb', '1']), wire('w4', ['rb', '2'], ['q1', 'B']),
      wire('w5', ['q1', 'E'], ['uno', 'GND']),
    ],
    boards: [uno({ '8': { type: 'digital', v: 5 }, '9': { type: 'digital', v: 5 } })],
  };
  const built = buildNetlist({ ...input, analysis: { kind: 'op' } });
  const r = await runNetlist(built.netlist);
  const nodeVoltages: Record<string, number> = {};
  for (const net of new Set(built.pinNetMap.values())) {
    if (net === '0') continue;
    try { nodeVoltages[net] = r.dcValue(`v(${net})`); } catch { /* not in plot */ }
  }
  const branchCurrents: Record<string, number> = {};
  for (const s of built.voltageSources) {
    try { branchCurrents[s.toLowerCase()] = r.dcValue(`i(${s.toLowerCase()})`); } catch { /* none */ }
  }
  return { built, nodeVoltages, branchCurrents };
}

describe('transistor ratings table', () => {
  it('covers every transistor in the parts list with datasheet values', () => {
    expect(TRANSISTOR_RATINGS['bjt-bc547']).toMatchObject({ maxI: 0.1, maxVce: 45, maxP: 0.5 });
    expect(TRANSISTOR_RATINGS['bjt-bc557']).toMatchObject({ maxI: 0.1, maxVce: 45 });
    expect(TRANSISTOR_RATINGS['bjt-2n3906']).toMatchObject({ maxI: 0.2, maxVce: 40 });
    expect(TRANSISTOR_RATINGS['bjt-2n2222']).toMatchObject({ maxI: 0.6, maxVce: 40 });
    expect(TRANSISTOR_RATINGS['bjt-2n3055']).toMatchObject({ maxI: 15, maxVce: 60 });
    expect(TRANSISTOR_RATINGS['mosfet-2n7000']).toMatchObject({ maxI: 0.2, maxVce: 60, maxVgs: 20 });
    expect(TRANSISTOR_RATINGS['mosfet-irf540']).toMatchObject({ maxI: 28, maxVce: 100, maxVgs: 20 });
    expect(TRANSISTOR_RATINGS['mosfet-irf9540']).toMatchObject({ maxI: 19, maxVce: 100, maxVgs: 20 });
    expect(TRANSISTOR_RATINGS['mosfet-fqp27p06']).toMatchObject({ maxI: 27, maxVce: 60, maxVgs: 25 });
  });
});

describe('transistorFindings (pure)', () => {
  const nets = new Map([['q:C', 'nc'], ['q:B', 'nb'], ['q:E', '0']]);
  const comp = [{ id: 'q', metadataId: 'bjt-bc547' }];

  it('stays quiet inside the ratings', () => {
    expect(transistorFindings(comp, { nc: 0.2, nb: 0.7 }, { v_q_isense: 0.01 }, nets)).toEqual([]);
  });
  it('flags collector current over the limit', () => {
    const f = transistorFindings(comp, { nc: 0.2, nb: 0.7 }, { v_q_isense: 0.25 }, nets);
    expect(f).toHaveLength(1);
    expect(f[0]).toMatchObject({ componentId: 'q', kind: 'transistor-current', severity: 'error' });
  });
  it('flags Vce over the limit, also for a PNP with negative values', () => {
    const f = transistorFindings(
      [{ id: 'q', metadataId: 'bjt-bc557' }], { nc: -50, nb: -0.7 }, { v_q_isense: -0.001 }, nets);
    expect(f.map((x) => x.kind)).toEqual(['transistor-voltage']);
  });
  it('flags power over Ptot on a small-signal part', () => {
    // 30 V * 60 mA = 1.8 W on a BC547 (500 mW); current and Vce are both inside the limits
    const f = transistorFindings(comp, { nc: 30, nb: 0.7 }, { v_q_isense: 0.06 }, nets);
    expect(f.map((x) => x.kind)).toEqual(['transistor-power']);
  });
  it('flags the gate voltage of a MOSFET', () => {
    const m = [{ id: 'm', metadataId: 'mosfet-2n7000' }];
    const mn = new Map([['m:D', 'nd'], ['m:G', 'ng'], ['m:S', '0']]);
    const f = transistorFindings(m, { nd: 5, ng: 24 }, { v_m_isense: 0.01 }, mn);
    expect(f.map((x) => x.kind)).toEqual(['transistor-gate']);
  });
  it('ignores parts without a rating and missing nets', () => {
    expect(transistorFindings([{ id: 'x', metadataId: 'resistor' }], {}, {}, new Map())).toEqual([]);
    expect(transistorFindings(comp, {}, {}, new Map())).toEqual([]);
  });
});

describe('transistor limits against a real solve', () => {
  it('flags a BC547 driven into a 10 ohm load (about 470 mA)', { timeout: 60_000 }, async () => {
    const { built, nodeVoltages, branchCurrents } = await solveBjt('bjt-bc547', '10');
    expect(Math.abs(branchCurrents['v_q1_isense'] ?? NaN)).toBeGreaterThan(0.3);
    const f = transistorFindings([{ id: 'q1', metadataId: 'bjt-bc547' }], nodeVoltages, branchCurrents, built.pinNetMap);
    expect(f.some((x) => x.kind === 'transistor-current' && x.severity === 'error')).toBe(true);
  });
  it('is quiet for a BC547 switching a 1 kohm load (about 5 mA)', { timeout: 60_000 }, async () => {
    const { built, nodeVoltages, branchCurrents } = await solveBjt('bjt-bc547', '1000');
    const f = transistorFindings([{ id: 'q1', metadataId: 'bjt-bc547' }], nodeVoltages, branchCurrents, built.pinNetMap);
    expect(f).toEqual([]);
  });
});
