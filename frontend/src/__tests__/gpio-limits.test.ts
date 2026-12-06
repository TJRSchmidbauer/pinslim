import { describe, it, expect } from 'vitest';
import { buildNetlist } from '../simulation/spice/NetlistBuilder';
import { BOARD_PIN_GROUPS } from '../simulation/spice/boardPinGroups';
import {
  gpioLimitsFor,
  gpioOverVoltageFindings,
  pinCurrentFindings,
} from '../simulation/verify/gpioLimits';
import type { BoardForSpice, BuildNetlistInput } from '../simulation/spice/types';
import { runNetlist } from './helpers/testSolver';

function board(id: string, kind: 'arduino-uno' | 'esp32', pins: BoardForSpice['pins']): BoardForSpice {
  const g = BOARD_PIN_GROUPS[kind]!;
  return {
    id, boardKind: kind, vcc: g.vcc, pins,
    groundPinNames: g.gnd, vccPinNames: g.vcc_pins,
    auxPinNames: g.aux?.pins, auxVolts: g.aux?.volts,
  };
}

const wire = (id: string, a: [string, string], b: [string, string]): BuildNetlistInput['wires'][number] => ({
  id, start: { componentId: a[0], pinName: a[1] }, end: { componentId: b[0], pinName: b[1] },
});

async function solve(input: Omit<BuildNetlistInput, 'analysis'>) {
  const built = buildNetlist({ ...input, analysis: { kind: 'op' } });
  const r = await runNetlist(built.netlist);
  const nodeVoltages: Record<string, number> = {};
  for (const net of new Set(built.pinNetMap.values())) {
    if (net === '0') continue;
    try { nodeVoltages[net] = r.dcValue(`v(${net})`); } catch { /* net not in the plot */ }
  }
  const branch = (name: string) => r.dcValue(`i(${name})`);
  return { built, nodeVoltages, branch };
}

describe('gpioLimitsFor', () => {
  it('knows the school boards and leaves others alone', () => {
    expect(gpioLimitsFor('arduino-uno')?.absMaxA).toBe(0.04);
    expect(gpioLimitsFor('esp32')?.maxInputV).toBe(3.6);
    expect(gpioLimitsFor('raspberry-pi-pico')?.ratedA).toBe(0.012);
    expect(gpioLimitsFor('raspberry-pi-pico')?.maxInputV).toBe(3.8);
    expect(gpioLimitsFor('stm32-bluepill')).toBeUndefined();
  });
});

describe('pin current', () => {
  it('flags a Uno pin 13 HIGH into 100 ohm (50 mA) as past the absolute maximum', { timeout: 60_000 }, async () => {
    const input: Omit<BuildNetlistInput, 'analysis'> = {
      components: [{ id: 'r1', metadataId: 'resistor', properties: { value: '100' } }],
      wires: [wire('w1', ['uno', '13'], ['r1', '1']), wire('w2', ['r1', '2'], ['uno', 'GND'])],
      boards: [board('uno', 'arduino-uno', { '13': { type: 'digital', v: 5 } })],
    };
    const { built, branch } = await solve(input);
    const key = 'v_uno_13';
    const found = pinCurrentFindings([{ id: 'uno', boardKind: 'arduino-uno' }], { [key]: branch(key) }, built.pinNetMap);
    expect(found).toHaveLength(1);
    expect(found[0]).toMatchObject({ pinName: '13', severity: 'error', kind: 'pin-current' });
    expect(found[0]!.value).toBeCloseTo(0.05, 3);
  });

  it('warns between the rated current and the absolute maximum, and is quiet below it', { timeout: 60_000 }, async () => {
    const run = async (ohms: string) => {
      const input: Omit<BuildNetlistInput, 'analysis'> = {
        components: [{ id: 'r1', metadataId: 'resistor', properties: { value: ohms } }],
        wires: [wire('w1', ['uno', '13'], ['r1', '1']), wire('w2', ['r1', '2'], ['uno', 'GND'])],
        boards: [board('uno', 'arduino-uno', { '13': { type: 'digital', v: 5 } })],
      };
      const { built, branch } = await solve(input);
      return pinCurrentFindings([{ id: 'uno', boardKind: 'arduino-uno' }], { v_uno_13: branch('v_uno_13') }, built.pinNetMap);
    };
    const warn = await run('170'); // 29 mA
    expect(warn).toHaveLength(1);
    expect(warn[0]!.severity).toBe('warning');
    expect(await run('330')).toHaveLength(0); // 15 mA, a normal LED
  });
});

describe('over-voltage', () => {
  it('flags an ESP32 input wired to a 5 V source', { timeout: 60_000 }, async () => {
    const input: Omit<BuildNetlistInput, 'analysis'> = {
      components: [{ id: 'src', metadataId: 'signal-generator', properties: { waveform: 'dc', offset: 5, amplitude: 0, frequency: 1 } }],
      wires: [wire('w1', ['src', 'SIG'], ['esp32', 'D4']), wire('w2', ['src', 'GND'], ['esp32', 'GND'])],
      boards: [board('esp32', 'esp32', { D4: { type: 'input' } })],
    };
    const { built, nodeVoltages } = await solve(input);
    const found = gpioOverVoltageFindings([{ id: 'esp32', boardKind: 'esp32' }], nodeVoltages, built.pinNetMap);
    expect(found.map((f) => f.pinName)).toContain('D4');
    expect(found[0]!.value).toBeGreaterThan(4.5);
  });

  it('is quiet for a 3.3 V signal and ignores the board supply pins', () => {
    const pinNetMap = new Map([['esp32:D4', 'n1'], ['esp32:VIN', 'aux_rail_5']]);
    expect(gpioOverVoltageFindings([{ id: 'esp32', boardKind: 'esp32' }], { n1: 3.3, aux_rail_5: 5 }, pinNetMap)).toEqual([]);
  });
});
