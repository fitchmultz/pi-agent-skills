/**
 * @param {unknown} value
 * @returns {value is Record<string, unknown>}
 */
export function isRecord(value) {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * @param {string} content
 * @param {string} file
 * @returns {unknown}
 */
export function parseJson(content, file) {
  try {
    /** @type {unknown} */
    const value = JSON.parse(content);
    return value;
  } catch (error) {
    if (error instanceof SyntaxError) {
      throw new SyntaxError(`Invalid JSON in ${file}: ${error.message}`, { cause: error });
    }
    throw error;
  }
}
