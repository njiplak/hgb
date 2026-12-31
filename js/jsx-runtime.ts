// Automatic JSX runtime (react/jsx-runtime and react/jsx-dev-runtime).
import { ELEMENT, Fragment, type Element } from "./core";

export { Fragment };

export function jsx(type: any, props: any, key?: any): Element {
  return { $$typeof: ELEMENT, type, props, key: key === undefined ? null : "" + key };
}

export const jsxs = jsx;
export const jsxDEV = jsx;
