import { describe, it, expect, beforeEach } from 'vitest';
import { useEditorStore } from '../store/useEditorStore';

describe('markCompiled keeps the dirty flag when code was typed during the build', () => {
  beforeEach(() => {
    useEditorStore.setState({ codeChangedSinceLastCompile: true });
  });

  it('clears the flag when nothing changed since the build started', () => {
    const v = useEditorStore.getState().contentVersion;
    useEditorStore.getState().markCompiled(v);
    expect(useEditorStore.getState().codeChangedSinceLastCompile).toBe(false);
  });

  it('keeps the flag up when a file was edited while the build ran', () => {
    const st = useEditorStore.getState();
    const v = st.contentVersion;
    st.setFileContent(st.files[0].id, 'void setup(){}\nvoid loop(){ /* typed during build */ }');
    useEditorStore.getState().markCompiled(v);
    expect(useEditorStore.getState().codeChangedSinceLastCompile).toBe(true);
  });

  it('still clears unconditionally without a version (firmware upload)', () => {
    useEditorStore.getState().markCompiled();
    expect(useEditorStore.getState().codeChangedSinceLastCompile).toBe(false);
  });
});
