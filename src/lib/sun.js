// Offline NOAA solar sunrise/sunset calculation for automatic day/night theming.

const RAD = Math.PI / 180;
const DEG = 180 / Math.PI;

/**
 * Compute local sunrise and sunset Date objects for `date` at `(lat, lng)`.
 * Uses the NOAA solar equations (90.833° zenith for atmospheric refraction).
 */
export function getSunTimes(date = new Date(), lat = 37.7749, lng = -122.4194) {
  const start = new Date(date.getFullYear(), date.getMonth(), date.getDate());
  const startOfYear = new Date(date.getFullYear(), 0, 0);
  const dayOfYear = Math.floor((start - startOfYear) / 86400000);

  const calc = (isSunrise) => {
    const lngHour = lng / 15;
    const t = dayOfYear + ((isSunrise ? 6 : 18) - lngHour) / 24;
    const M = 0.9856 * t - 3.289;
    let L = M + 1.916 * Math.sin(M * RAD) + 0.02 * Math.sin(2 * M * RAD) + 282.634;
    L = ((L % 360) + 360) % 360;

    let RA = DEG * Math.atan(0.91764 * Math.tan(L * RAD));
    RA = ((RA % 360) + 360) % 360;
    const Lquad = Math.floor(L / 90) * 90;
    const RAquad = Math.floor(RA / 90) * 90;
    RA = (RA + (Lquad - RAquad)) / 15;

    const sinDec = 0.39782 * Math.sin(L * RAD);
    const cosDec = Math.cos(Math.asin(sinDec));
    const cosH = (Math.cos(90.833 * RAD) - sinDec * Math.sin(lat * RAD)) / (cosDec * Math.cos(lat * RAD));
    if (cosH > 1 || cosH < -1) return null; // polar day/night

    const H = (isSunrise ? 360 - DEG * Math.acos(cosH) : DEG * Math.acos(cosH)) / 15;
    const T = H + RA - 0.06571 * t - 6.622;
    let UT = ((T - lngHour) % 24 + 24) % 24;
    const utcMidnight = Date.UTC(date.getFullYear(), date.getMonth(), date.getDate());
    let ms = utcMidnight + UT * 3600_000;
    // Handle UTC day wrap for western/eastern longitudes
    const localMidday = new Date(date.getFullYear(), date.getMonth(), date.getDate(), 12, 0, 0).getTime();
    if (ms - localMidday > 12 * 3600_000) ms -= 86400_000;
    if (localMidday - ms > 12 * 3600_000) ms += 86400_000;
    return new Date(ms);
  };

  const sunrise = calc(true);
  const sunset = calc(false);
  const isDark = sunrise && sunset ? date < sunrise || date >= sunset : date.getHours() < 6 || date.getHours() >= 19;
  return { sunrise, sunset, isDark };
}

export function resolveTheme(settings, now = new Date()) {
  const mode = settings?.themeMode || "sun";
  if (mode === "dark") return "dark";
  if (mode === "light") return "light";
  const lat = Number.isFinite(Number(settings?.locationLat)) ? Number(settings.locationLat) : 37.7749;
  const lng = Number.isFinite(Number(settings?.locationLng)) ? Number(settings.locationLng) : -122.4194;
  return getSunTimes(now, lat, lng).isDark ? "dark" : "light";
}
