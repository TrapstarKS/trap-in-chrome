/** Error with a stable machine-readable code that survives the hub/peer wire format. */
export class BridgeError extends Error {
  constructor(code, message, data) {
    super(message);
    this.name = 'BridgeError';
    this.code = code;
    if (data !== undefined) this.data = data;
  }

  toJSON() {
    return { code: this.code, message: this.message, data: this.data };
  }

  static from(obj) {
    if (obj instanceof BridgeError) return obj;
    if (obj && typeof obj === 'object') return new BridgeError(obj.code || 'ERROR', obj.message || 'Unknown error', obj.data);
    return new BridgeError('ERROR', String(obj));
  }
}

export const ERR = Object.freeze({
  NO_BROWSER: 'NO_BROWSER',
  MULTIPLE_BROWSERS: 'MULTIPLE_BROWSERS',
  BROWSER_NOT_FOUND: 'BROWSER_NOT_FOUND',
  TIMEOUT: 'TIMEOUT',
  DISCONNECTED: 'DISCONNECTED',
  BRIDGE_DOWN: 'BRIDGE_DOWN',
  PORT_IN_USE: 'PORT_IN_USE',
  TOOL: 'TOOL',
  BAD_REQUEST: 'BAD_REQUEST',
});
