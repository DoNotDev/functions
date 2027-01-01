/**
 * @fileoverview Server-side logging utility with Sentry integration
 * @description Structured logging for server environments with Sentry integration
 *
 * Sentry Integration:
 * - Uses @sentry/node for backend error tracking
 * - Automatically detects if Sentry is installed
 * - Works with or without Sentry (graceful degradation)
 * - Consumer must install @sentry/node and set SENTRY_DSN env var
 *
 * Usage:
 * ```typescript
 * import { logger } from '../shared/logger.js';
 *
 * logger.info('Server started', { port: 3000 });
 * logger.error('Database connection failed', { error: err });
 * ```
 *
 * @version 0.1.0
 * @since 0.0.1
 * @author AMBROISE PARK Consulting
 */

/** An `Error` has no enumerable field: without this it prints as `{}`. */
const errorAsFields = (_key: string, value: unknown): unknown =>
  value instanceof Error
    ? { ...value, name: value.name, message: value.message, stack: value.stack }
    : value;

let sentryEnabled = false;
let sentryClient: Pick<
  typeof import('@sentry/node'),
  'captureException' | 'captureMessage'
> | null = null;

let sentryInitialized = false;

/**
 * Initialize Sentry if not already done
 * Called lazily to avoid Firebase Functions issues
 *
 * @version 0.1.0
 * @since 0.0.1
 * @author AMBROISE PARK Consulting
 */
async function initializeSentry(): Promise<void> {
  if (sentryInitialized) return;

  try {
    const sentryDsn = process.env.SENTRY_DSN;
    if (sentryDsn) {
      const { init, captureException, captureMessage } =
        await import('@sentry/node');

      init({
        dsn: sentryDsn,
        environment: process.env.NODE_ENV || 'development',
      });

      sentryClient = { captureException, captureMessage };
      sentryEnabled = true;
    }
  } catch {
    sentryEnabled = false;
  } finally {
    sentryInitialized = true;
  }
}

/**
 * Log levels for structured logging
 */
export enum LogLevel {
  DEBUG = 0,
  INFO = 1,
  WARN = 2,
  ERROR = 3,
  FATAL = 4,
}

/**
 * Server-side logger with Sentry integration
 *
 * Features:
 * - Structured logging with context
 * - Automatic Sentry error reporting
 * - Performance monitoring
 * - Request correlation
 *
 * @example
 * ```typescript
 * import { logger } from '../shared/logger.js';
 *
 * // Basic logging
 * logger.info('Server started', { port: 3000 });
 *
 * // Error logging with Sentry
 * logger.error('Database error', { error: err, query: 'SELECT * FROM users' });
 *
 * // Performance logging
 * logger.info('Request completed', {
 *   duration: 150,
 *   status: 200,
 *   path: '/api/users'
 * });
 * ```
 */
export const logger = {
  /**
   * Log debug information
   * @param message - Log message
   * @param context - Additional context data
   *
   * @version 0.1.0
   * @since 0.0.1
   * @author AMBROISE PARK Consulting
   */
  debug(message: string, context?: Record<string, unknown>): void {
    this.log(LogLevel.DEBUG, message, context);
  },

  /**
   * Log informational messages
   * @param message - Log message
   * @param context - Additional context data
   *
   * @version 0.1.0
   * @since 0.0.1
   * @author AMBROISE PARK Consulting
   */
  info(message: string, context?: Record<string, unknown>): void {
    this.log(LogLevel.INFO, message, context);
  },

  /**
   * Log warning messages
   * @param message - Log message
   * @param context - Additional context data
   *
   * @version 0.1.0
   * @since 0.0.1
   * @author AMBROISE PARK Consulting
   */
  warn(message: string, context?: Record<string, unknown>): void {
    this.log(LogLevel.WARN, message, context);
  },

  /**
   * Log error messages with Sentry integration
   * @param message - Log message
   * @param context - Additional context data
   *
   * @version 0.1.0
   * @since 0.0.1
   * @author AMBROISE PARK Consulting
   */
  async error(
    message: string,
    context?: Record<string, unknown>
  ): Promise<void> {
    this.log(LogLevel.ERROR, message, context);

    if (!sentryInitialized) {
      await initializeSentry();
    }

    if (sentryEnabled && sentryClient) {
      try {
        if (context?.error instanceof Error) {
          sentryClient.captureException(context.error);
        } else {
          sentryClient.captureMessage(message, 'error');
        }
      } catch (sentryError) {
        console.error('Sentry error:', sentryError);
      }
    }
  },

  /**
   * Log fatal errors with Sentry integration
   * @param message - Log message
   * @param context - Additional context data
   *
   * @version 0.1.0
   * @since 0.0.1
   * @author AMBROISE PARK Consulting
   */
  async fatal(
    message: string,
    context?: Record<string, unknown>
  ): Promise<void> {
    this.log(LogLevel.FATAL, message, context);

    if (!sentryInitialized) {
      await initializeSentry();
    }

    if (sentryEnabled && sentryClient) {
      try {
        if (context?.error instanceof Error) {
          sentryClient.captureException(context.error);
        } else {
          sentryClient.captureMessage(message, 'fatal');
        }
      } catch (sentryError) {
        console.error('Sentry error:', sentryError);
      }
    }
  },

  /**
   * Core logging method
   * @param level - Log level
   * @param message - Log message
   * @param context - Additional context data
   *
   * @security Callers MUST NOT pass secrets (tokens, passwords, API keys) in context. Context is logged in plaintext.
   *
   * @version 0.1.0
   * @since 0.0.1
   * @author AMBROISE PARK Consulting
   */
  log(
    level: LogLevel,
    message: string,
    context?: Record<string, unknown>
  ): void {
    const timestamp = new Date().toISOString();
    const contextStr = context
      ? ` ${JSON.stringify(context, errorAsFields)}`
      : '';

    switch (level) {
      case LogLevel.DEBUG:
        console.debug(`[${timestamp}] [DEBUG] ${message}${contextStr}`);
        break;
      case LogLevel.INFO:
        console.info(`[${timestamp}] [INFO] ${message}${contextStr}`);
        break;
      case LogLevel.WARN:
        console.warn(`[${timestamp}] [WARN] ${message}${contextStr}`);
        break;
      case LogLevel.ERROR:
        console.error(`[${timestamp}] [ERROR] ${message}${contextStr}`);
        break;
      case LogLevel.FATAL:
        console.error(`[${timestamp}] [FATAL] ${message}${contextStr}`);
        break;
    }
  },

  /**
   * Check if Sentry is enabled
   * @returns True if Sentry is available and configured
   */
  isSentryEnabled(): boolean {
    return sentryEnabled;
  },

  /**
   * Get current log level (always DEBUG for server)
   * @returns Current log level
   */
  getLevel(): LogLevel {
    return LogLevel.DEBUG;
  },
};
