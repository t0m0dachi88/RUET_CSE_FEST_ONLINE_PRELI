import pino from 'pino';

/**
 * Creates a structured Pino logger with sensitive fields redacted by default.
 *
 * @param {object} [options]
 * @param {string} [options.level='info']
 * @param {string} [options.name='night-watch']
 * @param {boolean} [options.enabled=true]
 * @param {import('pino').DestinationStream} [options.destination]
 * @returns {import('pino').Logger}
 */
export function createLogger(options = {}) {
  const {
    level = process.env.LOG_LEVEL || 'info',
    name = 'night-watch',
    enabled = true,
    destination,
  } = options;

  const pinoOptions = {
    name,
    level,
    enabled,
    timestamp: pino.stdTimeFunctions.isoTime,
    redact: {
      paths: [
        'req.headers.authorization',
        'req.headers.cookie',
        'mongodbUri',
        'MONGODB_URI',
        '*.password',
        '*.secret',
        '*.token',
      ],
      censor: '[REDACTED]',
    },
  };

  return destination ? pino(pinoOptions, destination) : pino(pinoOptions);
}
