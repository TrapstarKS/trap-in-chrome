/** Logger that writes to stderr only; stdout carries the MCP protocol. */
export function createLogger({ level = process.env.TRAP_IN_CHROME_LOG || 'info', stream = process.stderr } = {}) {
  const order = { debug: 10, info: 20, error: 30, silent: 100 };
  const min = order[level] ?? order.info;
  const write = (lvl, msg) => {
    if (order[lvl] < min) return;
    stream.write(`[trap-in-chrome] ${lvl === 'info' ? '' : `${lvl}: `}${msg}\n`);
  };
  return {
    debug: (m) => write('debug', m),
    info: (m) => write('info', m),
    error: (m) => write('error', m),
  };
}

export const silentLogger = { debug() {}, info() {}, error() {} };
