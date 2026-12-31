// The automatic JSX runtime for `jsxImportSource: @motion-canvas/2d/lib`.
export const Fragment = Symbol('Fragment');

const isNodeClass = (type: any) => typeof type === 'function' && type.isNodeClass === true;

export function jsx(type: any, config: any, key?: string): any {
  const { ref, children, ...rest } = config;
  const flat = Array.isArray(children) ? children.flat(Infinity) : children;
  if (type === Fragment) return flat;
  if (isNodeClass(type)) {
    const node = new type({ ...rest, children: flat, key });
    ref?.(node);
    return node;
  }
  if (typeof type !== 'function') throw new Error(`Unknown JSX element <${String(type)}>`);
  return type({ ...rest, ref, children: flat, key });
}

export { jsx as jsxs, jsx as jsxDEV };
