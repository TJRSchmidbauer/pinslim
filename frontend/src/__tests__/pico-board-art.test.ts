// @vitest-environment jsdom
import { describe, it, expect } from 'vitest';
import '../components/velxio-components/PiPicoWElement';

describe('the Pico draws as a Pico, the Pico W as a Pico W', () => {
  const draw = (tag: string) => {
    const el = document.createElement(tag);
    document.body.appendChild(el);
    return el.shadowRoot!.querySelector('img')!;
  };

  it('uses the plain Pico picture for velxio-pi-pico', () => {
    const img = draw('velxio-pi-pico');
    expect(img.getAttribute('src')).toBe('/boards/pi-pico.svg');
    expect(img.getAttribute('alt')).toBe('Raspberry Pi Pico');
  });

  it('keeps the Pico W picture for velxio-pi-pico-w', () => {
    const img = draw('velxio-pi-pico-w');
    expect(img.getAttribute('src')).toBe('/boards/pi-pico-w.svg');
  });

  it('shares one pin table between the two', () => {
    const a = (document.createElement('velxio-pi-pico') as any).pinInfo;
    const b = (document.createElement('velxio-pi-pico-w') as any).pinInfo;
    expect(a.length).toBeGreaterThan(30);
    expect(a).toEqual(b);
  });
});
