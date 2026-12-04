function scoreMatch({ gates, desires }) {
  if (!Array.isArray(gates) || gates.length !== 2 || !gates.every(gate => ['pass', 'fail', 'unknown'].includes(gate))) {
    throw new TypeError('Two valid directional gates are required');
  }
  if (gates.some(gate => gate !== 'pass')) return { eligible: false, score: null };
  if (!Array.isArray(desires) || desires.length !== 2 || !desires.every(value => typeof value === 'number' && Number.isFinite(value) && value >= 0 && value <= 1)) {
    throw new TypeError('Two directional scores between 0 and 1 are required');
  }
  return { eligible: true, score: Math.sqrt(desires[0] * desires[1]) };
}

module.exports = { scoreMatch };
