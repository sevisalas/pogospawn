const API = 'https://map.pokecoords.com/api';
const NAME_SEARCH_FILTER_ID = 'f-3s6icymuvdx3io';
const EARTH_KM = 6371.0088;
const RADII = new Set([5, 10, 25, 50, 100, 150, 200, 250, 300]);

function distanceKm(a, b) {
  const rad = (value) => value * Math.PI / 180;
  const dLat = rad(b.lat - a.lat);
  const dLon = rad(b.lon - a.lon);
  const h = Math.sin(dLat / 2) ** 2
    + Math.cos(rad(a.lat)) * Math.cos(rad(b.lat)) * Math.sin(dLon / 2) ** 2;
  return 2 * EARTH_KM * Math.atan2(Math.sqrt(h), Math.sqrt(1 - h));
}

// PokéCoords usa la cookie de sesión solo para pedir una clave temporal
// (access_token) en /auth/refresh-token, igual que hace su web. Se pide una
// nueva en cada búsqueda para no depender de una clave fija que caduca.
async function credentials() {
  const session = process.env.POKECOORDS_SESSION_TOKEN?.replace(/[\r\n]+/g, '').trim();
  if (!session) return null;
  // Admite el valor suelto de session_token o la línea de cookies completa.
  const base = {
    Cookie: session.includes('=') ? session.replace(/^cookie:\s*/i, '') : `session_token=${session}`,
    Accept: 'application/json',
    'Content-Type': 'application/json',
    'x-language': 'en',
  };
  const refresh = await fetch(`${API}/auth/refresh-token`, { method: 'POST', headers: base, body: '{}' });
  if (!refresh.ok) return { refreshStatus: refresh.status };
  const data = await refresh.json().catch(() => ({}));
  if (!data.access_token) return { refreshStatus: 'sin access_token' };
  return { headers: { ...base, Authorization: `Bearer ${data.access_token}` } };
}

module.exports = async function handler(req, res) {
  res.setHeader('Cache-Control', 'no-store');
  if (req.method !== 'GET') {
    res.setHeader('Allow', 'GET');
    return res.status(405).json({ error: 'Método no permitido.' });
  }

  const lat = Number(req.query.lat);
  const lon = Number(req.query.lon);
  const radius = Number(req.query.radius || 25);
  const onlyHundos = req.query.hundos === 'true';
  const minimumLevel = Number(req.query.minLevel || 0);
  const pokemonIds = req.query.pokemonIds
    ? String(req.query.pokemonIds).split(',').map((value) => Number(value.trim()))
    : (req.query.pokemonId ? [Number(req.query.pokemonId)] : []);
  if (!Number.isFinite(lat) || Math.abs(lat) > 90 || !Number.isFinite(lon) || Math.abs(lon) > 180 || !RADII.has(radius)) {
    return res.status(400).json({ error: 'Centro o radio no válido. Radios permitidos: 5, 10, 25, 50 y 100 km.' });
  }
  if (pokemonIds.length > 50 || pokemonIds.some((id) => !Number.isInteger(id) || id < 1 || id > 2000)) {
    return res.status(400).json({ error: 'El número de Pokédex no es válido.' });
  }
  if (!Number.isInteger(minimumLevel) || minimumLevel < 0 || minimumLevel > 35) {
    return res.status(400).json({ error: 'El nivel mínimo debe estar entre 0 y 35.' });
  }

  try {
    const globalHundos = onlyHundos && pokemonIds.length === 0;
    // Sin sesión, PokéCoords permite: hundos globales (worldwide) y los ~100
    // Pokémon más cercanos a un punto (nearby, ignora radio y especie).
    // Solo la búsqueda por especie exige sesión.
    const nearbyOnly = pokemonIds.length === 0 && !globalHundos;
    let headers = { Accept: 'application/json', 'Content-Type': 'application/json' };
    if (pokemonIds.length) {
      const auth = await credentials();
      if (!auth) {
        return res.status(503).json({ error: 'Falta configurar el acceso de PokéCoords en Vercel.' });
      }
      if (!auth.headers) {
        return res.status(502).json({ error: `La búsqueda por Pokémon necesita una sesión válida de PokéCoords (renovación: ${auth.refreshStatus}).` });
      }
      headers = auth.headers;
    }
    // El HAR contiene este filtro para búsquedas por especie y el filtro
    // permanente para hundos. La combinación de hundos y radio es una inferencia.
    const body = {
      filter_id: onlyHundos ? 'permanent_100iv_filter' : NAME_SEARCH_FILTER_ID,
      min_iv: onlyHundos ? 100 : 0,
      max_iv: 100,
      min_lv: onlyHundos ? minimumLevel : Math.max(1, minimumLevel),
      max_lv: 35,
    };
    // PokéCoords' hundo filter is global: its recorded request omits the
    // location and range. Regional requests use Haversine filtering below.
    if (!globalHundos) {
      body.latitude = lat;
      body.longitude = lon;
      body.range = radius * 1000;
    }
    if (pokemonIds.length) body.selected_dex = [...new Set(pokemonIds)];

    const response = await fetch(`${API}/pokemon/${nearbyOnly ? 'nearby' : 'worldwide'}`, {
      method: 'POST',
      headers,
      body: JSON.stringify(nearbyOnly ? { latitude: lat, longitude: lon } : body),
    });
    if (!response.ok) {
      const detail = response.status === 401 || response.status === 403
        ? 'La sesión de PokéCoords ha caducado o no tiene acceso.'
        : `PokéCoords respondió HTTP ${response.status}.`;
      return res.status(response.status === 401 || response.status === 403 ? 502 : response.status).json({ error: detail });
    }

    const rows = await response.json();
    if (!Array.isArray(rows)) return res.status(502).json({ error: 'PokéCoords devolvió una respuesta inesperada.' });
    const center = { lat, lon };
    const unique = new Map();
    for (const row of rows) {
      const rowLat = Number(row.lat);
      const rowLon = Number(row.lng);
      if (!Number.isFinite(rowLat) || !Number.isFinite(rowLon)) continue;
      const distance = distanceKm(center, { lat: rowLat, lon: rowLon });
      if (onlyHundos && Number(row.iv) !== 100) continue;
      if (pokemonIds.length && Number(row.level) < minimumLevel) continue;
      if (!globalHundos && distance > radius) continue;
      const key = String(row.id ?? `${row.dex}:${rowLat}:${rowLon}:${row.despawn}`);
      if (!unique.has(key)) unique.set(key, { ...row, distance_km: Number(distance.toFixed(3)) });
    }

    const spawns = [...unique.values()];
    return res.status(200).json({
      provider: 'PokéCoords', center, radius_km: radius,
      scope: globalHundos ? 'global' : 'regional',
      count: spawns.length,
      hundos: spawns.filter((row) => Number(row.iv) === 100).length,
      generated_at: new Date().toISOString(), spawns,
    });
  } catch (error) {
    return res.status(502).json({ error: 'No se pudo consultar el feed de PokéCoords.', detail: error.message });
  }
};
