// The part of React's public API that makes sense without a DOM or re-renders.
// State keeps its initial value and effects never run: each frame is one pass.
import { createContext, ELEMENT, Fragment, type Context, type Element } from "./core";

export { createContext, Fragment };
export const Suspense = Fragment;
export const StrictMode = Fragment;

const flatten = (node: any, out: any[]): any[] => {
  if (Array.isArray(node)) for (const child of node) flatten(child, out);
  else if (node !== null && node !== undefined && typeof node !== "boolean") out.push(node);
  return out;
};

export const isValidElement = (value: any): boolean =>
  typeof value === "object" && value !== null && value.$$typeof === ELEMENT;

export function createElement(type: any, config?: any, ...children: any[]): Element {
  const { key, ...props } = config ?? {};
  if (children.length === 1) props.children = children[0];
  else if (children.length > 1) props.children = children;
  return { $$typeof: ELEMENT, type, props, key: key === undefined ? null : "" + key };
}

export function cloneElement(element: Element, config?: any, ...children: any[]): Element {
  const next = createElement(element.type, { ...element.props, ...config }, ...children);
  if (config?.key === undefined) next.key = element.key;
  return next;
}

export const Children = {
  toArray: (children: any) => flatten(children, []),
  count: (children: any) => flatten(children, []).length,
  map: (children: any, fn: (child: any, index: number) => any) =>
    children === null || children === undefined ? children : flatten(flatten(children, []).map(fn), []),
  forEach: (children: any, fn: (child: any, index: number) => void) =>
    flatten(children, []).forEach((child, i) => fn(child, i)),
  only: (child: any) => {
    if (!isValidElement(child)) throw new Error("Children.only expected a single element");
    return child;
  },
};

const noUpdates = () => {
  throw new Error("State updates are not supported: derive everything from useCurrentFrame()");
};

export const useContext = <T,>(context: Context<T>): T => context.current;
export const use = useContext;
export const useState = (initial?: any) => [typeof initial === "function" ? initial() : initial, noUpdates];
export const useReducer = (_reducer: any, arg: any, init?: any) => [init ? init(arg) : arg, noUpdates];
export const useMemo = <T,>(factory: () => T): T => factory();
export const useCallback = <T,>(fn: T): T => fn;
export const useRef = <T,>(initial: T) => ({ current: initial });
export const useEffect = () => {};
export const useLayoutEffect = useEffect;
export const useInsertionEffect = useEffect;
export const useImperativeHandle = useEffect;
export const useDebugValue = useEffect;
export const memo = <T,>(component: T): T => component;
export const forwardRef = (render: (props: any, ref: any) => any) => (props: any) =>
  render(props, props.ref ?? null);

export class Component {
  state: any = {};
  constructor(public props: any) {}
  setState() {
    noUpdates();
  }
}
(Component.prototype as any).isReactComponent = true;
export const PureComponent = Component;

export default {
  Children, Component, Fragment, PureComponent, StrictMode, Suspense, cloneElement, createContext,
  createElement, forwardRef, isValidElement, memo, use, useCallback, useContext, useDebugValue,
  useEffect, useImperativeHandle, useInsertionEffect, useLayoutEffect, useMemo, useReducer, useRef,
  useState,
};
