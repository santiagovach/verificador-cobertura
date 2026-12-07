// CPs catalogados como zona de peligro: sin ningún servicio (ni Protección ni firma física), igual
// que las zonas rojas de QRO (src/lib/qroZones.js). Mandan sobre el Sheet "Con Cobertura" y sobre la
// herencia por bloque de 10, así que no hace falta borrarlos del Sheet.
export const RED_ZONE_CPS = {
  '45645': 'Tlajomulco de Zúñiga, Jalisco: zona de peligro (Alely, 2026-12-07)',
}

export const isRedZoneCp = cp => !!cp && Object.prototype.hasOwnProperty.call(RED_ZONE_CPS, cp)
