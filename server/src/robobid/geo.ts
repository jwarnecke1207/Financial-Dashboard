/* Map math for RoboBid: GRS80 / NAD83 latitude-longitude to UTM metres and back (Krueger series; well under a metre in Texas). */
const A_ = 6378137, F_ = 1 / 298.257222101, K0 = 0.9996;
const N_ = F_ / (2 - F_), AA = A_ / (1 + N_) * (1 + N_ * N_ / 4 + N_ ** 4 / 64), E_ = Math.sqrt(F_ * (2 - F_));
const AL = [N_ / 2 - 2 * N_ * N_ / 3 + 5 * N_ ** 3 / 16, 13 * N_ * N_ / 48 - 3 * N_ ** 3 / 5, 61 * N_ ** 3 / 240];

export const zoneOf = (lon: number) => Math.floor((lon + 180) / 6) + 1;
export const epsgOf = (zone: number) => 26900 + zone; // NAD83 / UTM zone N

export function toUtm(lat: number, lon: number, zone: number): [number, number] {
  const phi = lat * Math.PI / 180, lam = lon * Math.PI / 180 - (-183 + 6 * zone) * Math.PI / 180;
  const t = Math.sinh(Math.atanh(Math.sin(phi)) - E_ * Math.atanh(E_ * Math.sin(phi)));
  const xi = Math.atan2(t, Math.cos(lam)), eta = Math.atanh(Math.sin(lam) / Math.sqrt(1 + t * t));
  let e = eta, n = xi;
  for (let j = 0; j < 3; j++) { e += AL[j] * Math.cos(2 * (j + 1) * xi) * Math.sinh(2 * (j + 1) * eta); n += AL[j] * Math.sin(2 * (j + 1) * xi) * Math.cosh(2 * (j + 1) * eta); }
  return [500000 + K0 * AA * e, K0 * AA * n];
}

export function toLatLon(E: number, N: number, zone: number): [number, number] {
  let lat = N / 110946, lon = -183 + 6 * zone + (E - 500000) / (111320 * Math.cos(lat * Math.PI / 180));
  for (let k = 0; k < 6; k++) {
    const [e0, n0] = toUtm(lat, lon, zone), d = 1e-5, [e1, n1] = toUtm(lat + d, lon, zone), [e2, n2] = toUtm(lat, lon + d, zone);
    const a = (e1 - e0) / d, b = (e2 - e0) / d, c = (n1 - n0) / d, dd = (n2 - n0) / d, det = a * dd - b * c, dE = E - e0, dN = N - n0;
    lat += (dd * dE - b * dN) / det; lon += (-c * dE + a * dN) / det;
  }
  return [lat, lon];
}
