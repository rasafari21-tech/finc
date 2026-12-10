/**
 * CNAE → categoría de FINC.
 *
 * El CNAE (Classificação Nacional de Atividades Econômicas, IBGE) es la
 * actividad con la que cada comercio está registrado en la Receita Federal.
 * Pluggy lo envía en `merchant.cnae` (p. ej. «4711302»). Es un registro
 * oficial, público y estable: sirve para cualquier comercio de Brasil sin
 * intervención manual y sin que ningún modelo decida nada.
 *
 * Criterio de la tabla: solo actividades inequívocas. Lo ambiguo (perfumería,
 * que puede ser higiene o estética; taxis y apps, que pueden ser o no
 * transporte al trabajo; educación superior; TV de pago) queda fuera y el
 * movimiento va a Pendientes.
 *
 * El techo NO se decide aquí: sale del catálogo de FINC (`defaultBucket`), y
 * después las reglas núcleo pueden corregirlo (p. ej. R-03 con restaurantes).
 *
 * Las categorías son las del catálogo existente (dominio/categorias.js).
 * Prefijos sin dígitos de control: división (2), grupo (3) o clase (4).
 */

import { POR_ID as CATEGORIAS } from '../categorias.js';
import { soloDigitos } from '../predicados.js';

export const VERSION_TABLA_CNAE = 1;

export const TABLA_CNAE = [
  // --- Esenciales ---------------------------------------------------------
  { prefijo: '4711', categoryId: 'mercado', actividad: 'Hipermercados y supermercados' },
  { prefijo: '4712', categoryId: 'mercado', actividad: 'Minimercados, mercearias y armazéns' },
  { prefijo: '4721', categoryId: 'mercado', actividad: 'Panaderías, lácteos y dulces' },
  { prefijo: '4722', categoryId: 'mercado', actividad: 'Carnicerías y pescaderías' },
  { prefijo: '4724', categoryId: 'mercado', actividad: 'Frutas y verduras' },
  { prefijo: '4729', categoryId: 'mercado', actividad: 'Otros alimentos' },
  { prefijo: '4771', categoryId: 'salud', actividad: 'Farmacias' },
  { prefijo: '861', categoryId: 'salud', actividad: 'Hospitales' },
  { prefijo: '863', categoryId: 'salud', actividad: 'Atención médica ambulatoria y odontológica' },
  { prefijo: '864', categoryId: 'salud', actividad: 'Diagnóstico y laboratorios' },
  { prefijo: '865', categoryId: 'salud', actividad: 'Profesionales de la salud' },
  { prefijo: '869', categoryId: 'salud', actividad: 'Otras actividades de salud' },
  { prefijo: '4731', categoryId: 'transporte', actividad: 'Combustibles' },
  { prefijo: '4912', categoryId: 'transporte', actividad: 'Metro y tren urbano' },
  { prefijo: '4921', categoryId: 'transporte', actividad: 'Autobús urbano' },
  { prefijo: '4922', categoryId: 'transporte', actividad: 'Autobús intermunicipal' },
  { prefijo: '351', categoryId: 'servicios', actividad: 'Energía eléctrica' },
  { prefijo: '3520', categoryId: 'servicios', actividad: 'Gas canalizado' },
  { prefijo: '3600', categoryId: 'servicios', actividad: 'Agua' },
  { prefijo: '611', categoryId: 'internet', actividad: 'Telefonía fija' },
  { prefijo: '612', categoryId: 'internet', actividad: 'Telefonía móvil' },
  { prefijo: '613', categoryId: 'internet', actividad: 'Telecomunicaciones por satélite' },
  { prefijo: '6190', categoryId: 'internet', actividad: 'Proveedores de internet' },
  { prefijo: '6511', categoryId: 'seguros', actividad: 'Seguros de vida' },
  { prefijo: '6512', categoryId: 'seguros', actividad: 'Seguros no vida' },
  { prefijo: '6550', categoryId: 'seguros', actividad: 'Planes de salud' },
  { prefijo: '7500', categoryId: 'mascota-salud', actividad: 'Veterinarias' },
  { prefijo: '851', categoryId: 'educacion', actividad: 'Educación infantil y fundamental' },
  { prefijo: '852', categoryId: 'educacion', actividad: 'Educación media' },

  // --- Recompensas --------------------------------------------------------
  { prefijo: '5611', categoryId: 'restaurante', actividad: 'Restaurantes, bares y cafeterías' },
  { prefijo: '5612', categoryId: 'restaurante', actividad: 'Comida ambulante' },
  { prefijo: '5620', categoryId: 'restaurante', actividad: 'Catering y comida a domicilio' },
  { prefijo: '5510', categoryId: 'viaje', actividad: 'Hoteles' },
  { prefijo: '5590', categoryId: 'viaje', actividad: 'Otros alojamientos' },
  { prefijo: '511', categoryId: 'viaje', actividad: 'Transporte aéreo de pasajeros' },
  { prefijo: '7911', categoryId: 'viaje', actividad: 'Agencias de viajes' },
  { prefijo: '5914', categoryId: 'ocio', actividad: 'Cines' },
  { prefijo: '9001', categoryId: 'ocio', actividad: 'Espectáculos y artes escénicas' },
  { prefijo: '9329', categoryId: 'ocio', actividad: 'Otras actividades de ocio' },
  { prefijo: '4781', categoryId: 'ropa', actividad: 'Ropa y accesorios' },
  { prefijo: '4782', categoryId: 'ropa', actividad: 'Calzado' },
  { prefijo: '9602', categoryId: 'belleza', actividad: 'Peluquerías y estética' },
  { prefijo: '9200', categoryId: 'apuesta', actividad: 'Loterías y apuestas' },
];

/** La entrada más específica (prefijo más largo) que corresponde a un CNAE. */
export function buscarCnae(cnae) {
  const c = soloDigitos(cnae);
  if (!c) return null;
  let mejor = null;
  for (const e of TABLA_CNAE) {
    if (c.startsWith(e.prefijo) && (!mejor || e.prefijo.length > mejor.prefijo.length)) mejor = e;
  }
  return mejor;
}

/** Techo que corresponde a una entrada: el del catálogo de FINC. */
export function techoDe(entrada) {
  return CATEGORIAS[entrada?.categoryId]?.defaultBucket ?? null;
}

/** Prefijos agrupados por categoría, para construir una regla por categoría. */
export function prefijosPorCategoria() {
  const mapa = new Map();
  for (const e of TABLA_CNAE) {
    if (!mapa.has(e.categoryId)) mapa.set(e.categoryId, []);
    mapa.get(e.categoryId).push(e.prefijo);
  }
  return mapa;
}

/**
 * Segunda capa: palabras genéricas en la descripción del banco (D10).
 *
 * Para compras sin datos del comercio (las de tarjeta de débito no los traen).
 * Solo palabras comunes del portugués que nombran el tipo de negocio, nunca
 * marcas, y con exclusiones explícitas para lo que se parece pero no es: «Mercado
 * Livre» o «Mercado Pago» contienen «mercado» y no son supermercados.
 *
 * Va DESPUÉS del CNAE: el registro oficial manda sobre el texto.
 */
export const TABLA_TEXTO = [
  {
    categoryId: 'mercado',
    palabras: ['supermercado', 'mercado', 'atacadao', 'atacarejo', 'hortifruti', 'sacolao', 'quitanda', 'acougue', 'padaria', 'mercearia'],
    excluir: ['mercado livre', 'mercadolivre', 'mercado pago', 'mercadopago'],
  },
  // SESI: comedor de la industria; para el propietario es su comida diaria (D18).
  { categoryId: 'alimentacion', palabras: ['sesi '], excluir: [] },
  { categoryId: 'salud', palabras: ['farmacia', 'drogaria'], excluir: [] },
  { categoryId: 'transporte', palabras: ['auto posto', 'posto de combustivel', 'combustivel'], excluir: [] },
  { categoryId: 'restaurante', palabras: ['restaurante', 'lanchonete', 'pizzaria', 'churrascaria'], excluir: [] },
];
