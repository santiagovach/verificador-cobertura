import { useState, useCallback, useRef } from 'react'
import coverageData from '../data/coverage.json'
import { checkSignatureRadar, applyQroSigningZone } from '../lib/coverageRadius.js'
import { resolveQro, isQueretaroState, isQroMetro } from '../lib/qroZones.js'
import { distanceToNearestCoverage } from '../lib/coverageProximity.js'
import { pointInMunicipality } from '../lib/municipalityContains.js'
import { checkPIC } from '../utils/api.js'
import { radarRevenue, actualFeeForPlan } from '../data/protectionPlans.js'
import { PENDING_CONFIRMATION, isPendingConfirmation } from '../data/pendingMunicipalities.js'
import { isRedZoneCp } from '../data/redZoneCps.js'

const CP_REGEX = /^\d{5}$/

function normalize(str) {
  return (str || '')
    .toLowerCase()
    .normalize('NFD')
    .replace(/[̀-ͯ]/g, '')
    .trim()
}

const GOOGLE_STATE_NORMALIZE = {
  'distrito federal': 'ciudad de mexico',
  'ciudad de mexico': 'ciudad de mexico',
  'estado de mexico': 'mexico',
  'mexico': 'mexico',
}

function normalizeState(googleStateName) {
  const n = normalize(googleStateName)
  return GOOGLE_STATE_NORMALIZE[n] || n
}

// ─── Cobertura de protección ──────────────────────────────────────────────────

const coveredMunicipalityMap = {}
const coveredEstadoSet = new Set()

for (const { municipio, estado } of coverageData.municipalities) {
  const key = `${normalize(municipio)}|||${normalize(estado)}`
  coveredMunicipalityMap[key] = { municipio, estado }
  coveredEstadoSet.add(normalizeState(estado))
}

function findCoveredMunicipality(googleMunicipio, googleEstado) {
  const normMun = normalize(googleMunicipio)
  const normEst = normalizeState(googleEstado)

  const direct = coveredMunicipalityMap[`${normMun}|||${normEst}`]
  if (direct) return direct

  // CDMX: entire city has coverage. For CP searches Google returns "Ciudad de México" as
  // locality; for specific-address searches it may return the colonia name instead, so we
  // cannot rely on normMun === normEst — just checking the state is enough.
  if (normalizeState(googleEstado) === 'ciudad de mexico') {
    return { municipio: googleMunicipio, estado: googleEstado }
  }

  return null
}

// ─── Geocoding ────────────────────────────────────────────────────────────────

// Google no respondió (Maps no cargó, llave/cuota/facturación): distinto de "no existe esa dirección".
class MapsUnavailableError extends Error {}

async function geocode(query, isCP = false) {
  // Se espera a Geocoder y no solo a google.maps: al abrir la página, google.maps existe antes de
  // que cargue la librería de geocoding y una búsqueda rápida tronaba ("Geocoder is not a constructor").
  let g = window.google?.maps
  for (let i = 0; i < 40 && !g?.Geocoder; i++) {
    await new Promise(r => setTimeout(r, 150))
    g = window.google?.maps
  }
  if (!g?.Geocoder) throw new MapsUnavailableError()

  const geocoder = new g.Geocoder()
  const request = isCP
    ? { componentRestrictions: { country: 'MX', postalCode: query } }
    : { address: query, componentRestrictions: { country: 'MX' } }

  try {
    const { results } = await geocoder.geocode(request)
    if (!results?.[0]) return null

    const components = results[0].address_components || []
    const loc = results[0].geometry?.location

    const get = (...types) => {
      for (const type of types) {
        const c = components.find(c => c.types.includes(type))
        if (c) return c.long_name
      }
      return null
    }

    // Colonias, fraccionamientos o municipios ("Juriquilla, Qro.") geocodifican sin CP: se toma el
    // CP del punto con geocodificación inversa en vez de responder "No encontramos esa dirección".
    let cp = get('postal_code')
    if (!cp && loc) {
      try {
        const { results: reverse } = await geocoder.geocode({ location: loc })
        cp = reverse
          ?.flatMap(r => r.address_components || [])
          .find(c => c.types.includes('postal_code'))?.long_name ?? null
      } catch { /* sin CP: se reporta como no encontrada */ }
    }

    return {
      cp,
      municipio: get('locality', 'administrative_area_level_2', 'sublocality_level_1'),
      // Municipio político — mejor etiqueta que 'locality' (que puede ser una
      // colonia o poblado) cuando Google lo devuelve.
      adminMunicipio: get('administrative_area_level_2'),
      estado: get('administrative_area_level_1'),
      lat: loc?.lat() ?? null,
      lng: loc?.lng() ?? null,
    }
  } catch (err) {
    if (['ZERO_RESULTS', 'INVALID_REQUEST'].includes(err?.code)) return null
    throw new MapsUnavailableError(err?.code || err?.message)
  }
}

// Caché de geocodificación por sesión: al recalcular (cambia la renta, el plan o el asesor) se
// reusa la ubicación de la misma dirección en vez de volver a llamar a Google.
const geocodeCache = new Map()
async function geocodeCached(query, isCP = false) {
  const k = `${isCP ? 'cp' : 'addr'}|${query}`
  if (geocodeCache.has(k)) return geocodeCache.get(k)
  const geo = await geocode(query, isCP)
  if (geo) geocodeCache.set(k, geo)
  return geo
}

// CP: sin Google igual se puede contestar la cobertura con el Sheet; solo falta la ubicación.
async function geocodeOrNull(query, isCP) {
  try {
    return await geocodeCached(query, isCP)
  } catch (err) {
    if (err instanceof MapsUnavailableError) return null
    throw err
  }
}

// ─── Hook ─────────────────────────────────────────────────────────────────────

export function useSearch() {
  const [result, setResultState] = useState(null)
  const [isLoading, setIsLoading] = useState(false)
  // Solo la búsqueda más reciente puede escribir el resultado: si una anterior (con otra dirección,
  // renta o asesor) termina después — p. ej. por el check de PIC — ya no lo sobrescribe.
  const latestSearchRef = useRef(0)

  // refresh: recálculo de la misma dirección porque cambió renta/plan/tipo/asesor — el resultado
  // anterior se queda en pantalla hasta que llega el nuevo (sin parpadeo).
  const search = useCallback(async (query, { rentAmount, planId, propertyType, party, agency, accessToken, refresh = false } = {}) => {
    const searchId = ++latestSearchRef.current
    const setResult = value => { if (searchId === latestSearchRef.current) setResultState(value) }
    setIsLoading(true)
    if (!refresh) setResult(null)

    try {
      let cp = null
      let lat = null
      let lng = null
      let geocodedMunicipio = null
      let geocodedEstado = null
      let geocodedAdminMunicipio = null

      if (CP_REGEX.test(query.trim())) {
        cp = query.trim()
        const geo = await geocodeOrNull(cp, true)
        if (geo) {
          lat = geo.lat
          lng = geo.lng
          geocodedMunicipio = geo.municipio
          geocodedAdminMunicipio = geo.adminMunicipio
          geocodedEstado = geo.estado
        }
      } else {
        const geo = await geocodeCached(query)
        if (!geo?.cp) {
          setResult({ error: 'No encontramos esa dirección. Prueba con un código postal de 5 dígitos.' })
          return
        }
        cp = geo.cp
        lat = geo.lat
        lng = geo.lng
        geocodedMunicipio = geo.municipio
        geocodedAdminMunicipio = geo.adminMunicipio
        geocodedEstado = geo.estado
      }

      // Radar de firma física por puntos (abogados/oficinas) — pensado para
      // usarse ANTES de que exista un deal (Sales/CS decide si vale la pena
      // avanzar). SIEMPRE se calcula (distancia + capa) en cuanto hay
      // coordenadas; renta/PIC/plan son opcionales y solo afinan el
      // resultado — sin ellos, se evalúa con el peor caso (renta $0, sin
      // PIC), que es exactamente lo que se necesita para decidir gratis vs.
      // tarifa. Ver src/lib/uberFareEstimate.js.
      const resolveRadar = async (searchLat, searchLng, plaza, { withPIC = true } = {}) => {
        if (searchLat == null || searchLng == null) return null
        const hasRentAmount = rentAmount != null && rentAmount !== '' && !Number.isNaN(rentAmount)

        // El radar decide con el cobro real de la operación (plan, plaza, tipo de inmueble, mínimo y
        // tope) menos el Uber del abogado. Ver src/lib/coverageRadius.js.
        const operationRevenue = hasRentAmount ? radarRevenue(rentAmount, planId, { plaza, propertyType }) : 0
        // Revenue = cobro antes de IVA (lo que MoradaUno reconoce como
        // ingreso; el IVA es un traspaso al SAT, no revenue).
        const revenue = hasRentAmount ? actualFeeForPlan(rentAmount, planId, { plaza, propertyType }) : null

        const point = { lat: searchLat, lng: searchLng }
        let radar = checkSignatureRadar(point, { revenue: operationRevenue, isPIC: false })

        // PIC solo puede cambiar el resultado entre 6 y 25 km cuando sin PIC no alcanza, así que solo
        // ahí se consulta. Si Metabase falla, el radar se queda como "no PIC" con aviso — antes el
        // error borraba todo el resultado de firma física.
        let picError = null
        const organizationIds = []
        if (party?.type === 'broker' && party.organizationId) organizationIds.push(party.organizationId)
        if (agency?.id) organizationIds.push(agency.id)
        const landlordId = party?.type === 'landlord' ? party.id : undefined
        const brokerId = party?.type === 'broker' ? party.id : undefined
        const picCanMatter = radar && !radar.covered && radar.distanceKm > 6 && radar.distanceKm <= 25
        if (withPIC && picCanMatter && (landlordId || brokerId || organizationIds.length > 0)) {
          try {
            const picResult = await checkPIC(accessToken, { landlordId, brokerId, organizationIds })
            if (picResult.isPIC) radar = checkSignatureRadar(point, { revenue: operationRevenue, isPIC: true })
          } catch (err) {
            picError = err.message
          }
        }

        return radar && { ...radar, picError, rentAmountRaw: hasRentAmount ? rentAmount : null, planId: planId || null, revenue }
      }

      // 0. Querétaro se decide con el mapa de Zion (src/lib/qroZones.js), no con el Sheet: zona
      //    metropolitana con cobertura, zonas rojas sin servicio y firma presencial solo en su zona.
      const qro = await resolveQro({ lat, lng })
      if (qro?.red) {
        setResult({ hasCoverage: false, nearCoverage: false, redZone: true, firmaFisicaRadar: null, cp, municipio: geocodedAdminMunicipio || geocodedMunicipio, estado: 'Querétaro', lat, lng })
        return
      }
      if (qro) {
        const radar = await resolveRadar(lat, lng, 'Querétaro', { withPIC: false })
        setResult({
          hasCoverage: true,
          firmaFisicaRadar: applyQroSigningZone(radar, qro.inSigningZone),
          plaza: 'Querétaro',
          cp,
          municipio: qro.municipio,
          estado: qro.estado,
          lat,
          lng,
        })
        return
      }

      // 0b. CPs catalogados como zona de peligro (src/data/redZoneCps.js): sin servicio aunque el Sheet
      //     o su bloque de 10 los traigan.
      if (isRedZoneCp(cp)) {
        setResult({ hasCoverage: false, nearCoverage: false, redZone: true, firmaFisicaRadar: null, cp, municipio: geocodedAdminMunicipio || geocodedMunicipio, estado: geocodedEstado, lat, lng })
        return
      }

      // 1. Exact CP match
      //    El Sheet asigna rangos de CP en bloque a un municipio (62520 aparece
      //    como Cuernavaca aunque es Tepoztlán): si el punto geocodificado cae
      //    fuera del polígono de ese municipio, el renglón está mal → sin
      //    cobertura. Sin polígono/coordenadas se confía en el Sheet.
      //    El Sheet lista muchos CPs por bloques de 10 (04360 cubre 04360–04369 en
      //    CDMX; 76070 cubre 76079 en Querétaro; León y Morelos van 100% por
      //    bloques), así que un CP sin renglón propio hereda el de su bloque. Fuera
      //    de CDMX el bloque solo cuenta si el punto cae dentro del polígono del
      //    municipio del bloque (Santiago, 2026-10-30) — sin polígono no se hereda.
      //    Un CP puede venir con varios municipios (el Sheet repite ~130): cuenta el
      //    renglón cuyo polígono contiene el punto.
      const ownEntries = (cp && coverageData.byCp[cp]) || []
      const blockEntries = ownEntries.length ? [] : (cp && coverageData.byCp[`${cp.slice(0, 4)}0`]) || []
      const isCdmx = entry => normalizeState(entry.estado) === 'ciudad de mexico'
      const containment = await Promise.all(
        [...ownEntries, ...blockEntries].map(e => (isCdmx(e) ? true : pointInMunicipality(e, { lat, lng })))
      )
      const ownChecks = containment.slice(0, ownEntries.length)
      const blockChecks = containment.slice(ownEntries.length)
      const sheetEntry =
        ownEntries[ownChecks.indexOf(true)] ||
        ownEntries[ownChecks.indexOf(null)] ||
        blockEntries[blockChecks.indexOf(true)] ||
        null
      // QRO fuera de la zona metropolitana: sin cobertura aunque el Sheet lo traiga. Sin ubicación
      // (Maps caído) no se puede validar y se confía en el Sheet.
      const exactEntry = sheetEntry && isQueretaroState(sheetEntry.estado) && lat != null ? null : sheetEntry
      // 1b. Municipios por confirmar (San Quintín, San Felipe): todo el municipio, venga o no su CP
      //     en el Sheet, responde "por confirmar" en vez de sí/no.
      const pendingEntry = exactEntry && isPendingConfirmation(exactEntry.municipio, exactEntry.estado)
        ? exactEntry
        : !exactEntry && lat != null
          ? PENDING_CONFIRMATION[(await Promise.all(PENDING_CONFIRMATION.map(m => pointInMunicipality(m, { lat, lng }, 0)))).indexOf(true)]
          : null
      if (pendingEntry) {
        setResult({
          hasCoverage: false,
          pendingConfirmation: true,
          // Sin cobertura de Protección no se ofrece firma física: ni línea en el banner ni anillos en el mapa.
          firmaFisicaRadar: null,
          cp,
          municipio: pendingEntry.municipio,
          estado: pendingEntry.estado,
          lat,
          lng,
        })
        return
      }

      if (exactEntry) {
        if (!lat && !lng) {
          const fallback = await geocodeOrNull(`${exactEntry.municipio}, ${exactEntry.estado}, México`)
          if (fallback) { lat = fallback.lat; lng = fallback.lng }
        }
        setResult({
          hasCoverage: true,
          firmaFisicaRadar: await resolveRadar(lat, lng, exactEntry.plaza),
          plaza: exactEntry.plaza,
          cp,
          municipio: exactEntry.municipio,
          estado: exactEntry.estado,
          lat,
          lng,
        })
        return
      }

      // 2. No coverage — ni el CP ni su bloque de 10 (validado por polígono) están en
      //    "Con Cobertura". No hay fallback por municipio ni por prefijo más amplio.
      const distanceToCoverageKm = distanceToNearestCoverage({ lat, lng })
      // El mapa pinta de morado todo municipio con al menos un CP con cobertura (mismo criterio que
      // CoverageLayer). Si el CP cae en uno de esos sin estar en el listado, el banner lo explica para
      // que el morado no se lea como "todo el municipio tiene cobertura" (caso Zapopan 45200).
      let munName = geocodedAdminMunicipio || geocodedMunicipio
      let munEstado = geocodedEstado
      let inPaintedMunicipality = !!munName && !!findCoveredMunicipality(munName, munEstado) &&
        !(isQueretaroState(munEstado) && !isQroMetro(munName, munEstado))
      // Google a veces devuelve el CP solo con el estado (45200 → "45200 Jalisco"): el municipio se
      // saca del punto con los mismos polígonos morados del mapa.
      if (!munName && lat != null) {
        const hits = await Promise.all(coverageData.municipalities.map(m => pointInMunicipality(m, { lat, lng }, 0)))
        const m = coverageData.municipalities[hits.indexOf(true)]
        if (m && !(isQueretaroState(m.estado) && !isQroMetro(m.municipio, m.estado))) {
          munName = m.municipio
          munEstado = m.estado
          inPaintedMunicipality = true
        }
      }
      setResult({
        hasCoverage: false,
        nearCoverage: distanceToCoverageKm != null && distanceToCoverageKm <= 10,
        inPaintedMunicipality,
        distanceToCoverageKm,
        // Sin cobertura de Protección no se ofrece firma física: ni línea en el banner ni anillos en el mapa.
        firmaFisicaRadar: null,
        cp,
        municipio: munName,
        estado: munEstado,
        lat,
        lng,
      })
    } catch (err) {
      console.error('[verificador] error al verificar', err)
      setResult({
        error: err instanceof MapsUnavailableError
          ? 'Google Maps no respondió, así que no pudimos ubicar la dirección. Intenta de nuevo en un momento o busca por código postal.'
          : 'Ocurrió un error al verificar. Intenta de nuevo.',
      })
    } finally {
      if (searchId === latestSearchRef.current) setIsLoading(false)
    }
  }, [])

  const clear = useCallback(() => {
    latestSearchRef.current++
    setResultState(null)
    setIsLoading(false)
  }, [])

  const selectMunicipality = useCallback((municipio, estado) => {
    const munMatch = findCoveredMunicipality(municipio, estado)
    if (!munMatch) return
    latestSearchRef.current++
    setResultState({
      hasCoverage: true,
      // La cobertura es por CP, no por municipio entero: el banner pide buscar la dirección.
      fromMapClick: true,
      cp: null,
      municipio: munMatch.municipio,
      estado: munMatch.estado,
      lat: null,
      lng: null,
    })
  }, [])

  return { result, isLoading, search, clear, selectMunicipality }
}
