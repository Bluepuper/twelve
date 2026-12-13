export function validKey(value) {
  return typeof value === 'string' && /^[A-Za-z0-9._~+/-]{1,256}={0,2}$/.test(value)
}
