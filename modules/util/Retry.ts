/**
 * Gets next timeout using the full jitter pattern.
 *
 * NOTE that there are no checks for argument correctness, so either do the math or use defaults.
 *
 * @param {number} retry - The retry number.
 * @param {number} minDelay - The minimal delay in milliseconds.
 * @param {number} base - The exponent base.
 * @param {number} [maxDelay] - Optional maximum delay cap in milliseconds.
 * @returns {number} - The amount of waiting before trying another time given in milliseconds.
 * @private
 */
// eslint-disable-next-line max-params
export function getJitterDelay(retry: number, minDelay: number = 500, base: number = 2, maxDelay?: number): number {
    const upperBound = maxDelay !== undefined
        ? Math.min(Math.pow(base, retry) * 1000, maxDelay)
        : Math.pow(base, retry) * 1000;

    return Math.floor((Math.random() * (upperBound - minDelay)) + minDelay);
}
