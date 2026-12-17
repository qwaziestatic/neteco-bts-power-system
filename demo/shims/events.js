// Minimal EventEmitter for the browser build (pipeline.js uses on/emit only).
export class EventEmitter {
  constructor() { this._l = new Map(); }
  on(type, fn) { if (!this._l.has(type)) this._l.set(type, []); this._l.get(type).push(fn); return this; }
  off(type, fn) { this._l.set(type, (this._l.get(type) ?? []).filter((f) => f !== fn)); return this; }
  emit(type, ...args) { for (const fn of this._l.get(type) ?? []) fn(...args); return (this._l.get(type) ?? []).length > 0; }
}
export default { EventEmitter };
