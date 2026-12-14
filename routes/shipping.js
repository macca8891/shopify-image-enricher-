const express = require('express');
const Product = require('../models/Product');
const Shop = require('../models/Shop');
const ShippingOptionSettings = require('../models/ShippingOptionSettings');
const logger = require('../utils/logger');
const ShippingService = require('../services/ShippingService');
const BuckyDropService = require('../services/BuckyDropService');
const quoteLog = require('../utils/quoteLog');
const xml2js = require('xml2js');
const axios = require('axios');
const { shopifyApi, ApiVersion } = require('@shopify/shopify-api');
const { restResources } = require('@shopify/shopify-api/rest/admin/2023-04');
require('@shopify/shopify-api/adapters/node');

const router = express.Router();

// Store last request details for debugging (keep last 10 requests)
let lastRequestDetails = null;
let recentRequests = []; // Store last 10 requests
const MAX_RECENT_REQUESTS = 10;
let detailedProcessingLogs = []; // Store processing logs for debug endpoint

// Snapshot of the most recent filtering pass, keyed by destination country.
// Powers the shipping options admin page (public/shipping-options.html): it
// records every raw route BuckyDrop returned and which rule removed it, so
// hidden options are visible instead of silently disappearing.
let lastFilterAnalysis = {};

// PERF: product metafields are fetched live from Shopify on nearly every quote
// (the Product collection is not populated for this shop, so the DB lookup
// always misses). That costs 450-870ms per request on the checkout hot path,
// and the data - weight and dimensions - changes rarely. Cache it in process.
const METAFIELD_CACHE_TTL_MS = 15 * 60 * 1000;
const METAFIELD_CACHE_MAX = 2000;
const metafieldCache = new Map(); // productId -> { metafields, expires }

// PERF: cache BuckyDrop's own response for a short window.
//
// This stores what BuckyDrop actually returned - not a predicted or modelled
// price - so a cache hit serves a real quote at most RATE_CACHE_TTL_MS old.
// Shopify calls this endpoint several times during one checkout (address edits,
// quantity changes) and each call otherwise costs a fresh ~2s round trip.
//
// Deliberately caches the RAW routes rather than the finished rate list, so the
// merchant's shipping-option toggles and the dedup rules are re-applied every
// request. Changing a toggle therefore takes effect immediately.
const RATE_CACHE_TTL_MS = 15 * 60 * 1000;
const RATE_CACHE_MAX = 1000;
const rateCache = new Map();

// PERF: the shipping-option settings were read from MongoDB on every quote.
// Railway sits far from the Atlas cluster, so that one round trip was almost
// the entire cost of a cache-hit request (~750ms of a 751ms response).
// A short TTL is enough here, and saving from the admin panel invalidates the
// entry explicitly, so toggling an option still applies immediately.
const SETTINGS_CACHE_TTL_MS = 30 * 1000;
const settingsCache = new Map(); // shop -> { settings, expires }

async function getShippingOptionSettings(shop) {
    const hit = settingsCache.get(shop);
    if (hit && Date.now() < hit.expires) return hit.settings;

    const settings = await ShippingOptionSettings.forShop(shop);
    settingsCache.set(shop, { settings, expires: Date.now() + SETTINGS_CACHE_TTL_MS });
    return settings;
}

function invalidateSettingsCache(shop) {
    settingsCache.delete(shop);
}

function rateCacheKey(shopDomain, countryCode, weightKg, dims, productInfo, postcode) {
    // Round so trivially different carts share an entry. 10g of weight and a
    // millimetre of size are finer than BuckyDrop's own pricing steps.
    const w = Number(weightKg || 0).toFixed(2);
    const h = Math.round((dims && dims.height) || 0);
    const l = Math.round((dims && dims.length) || 0);
    const wd = Math.round((dims && dims.width) || 0);
    const flags = `${productInfo && productInfo.isClothing ? 1 : 0}${productInfo && productInfo.isBattery ? 1 : 0}`;
    // BuckyDrop prices by postcode (remote areas cost far more: Sydney CNY 71 vs Alice Springs CNY 90+, London 62 vs
    // Orkney 83, tested 2026-10-05), so the postcode must be part of the key or one customer's quote is served to another.
    const pc = String(postcode || '').toUpperCase().replace(/\s+/g, '');
    return `${shopDomain}|${countryCode}|${pc}|${w}|${h}x${l}x${wd}|${flags}`;
}

function getCachedRates(key) {
    const hit = rateCache.get(key);
    if (!hit) return null;
    if (Date.now() > hit.expires) {
        rateCache.delete(key);
        return null;
    }
    rateCache.delete(key);
    rateCache.set(key, hit);
    return { result: hit.result, ageMs: Date.now() - hit.storedAt };
}

function setCachedRates(key, result) {
    if (!result || !Array.isArray(result.allRoutes) || result.allRoutes.length === 0) return;
    if (rateCache.size >= RATE_CACHE_MAX) {
        rateCache.delete(rateCache.keys().next().value);
    }
    rateCache.set(key, { result, storedAt: Date.now(), expires: Date.now() + RATE_CACHE_TTL_MS });
}

// RESILIENCE: BuckyDrop occasionally answers with success=false or no routes
// (a few percent of calls under load). With no other carrier, one bad answer
// meant "Shipping not available" and a lost checkout. On a miss we retry once,
// and if that also fails we serve the last good BuckyDrop answer for the same
// country and weight band from the past 15 minutes. Still a real quote, never
// a modelled price.
const LAST_GOOD_TTL_MS = 15 * 60 * 1000;
const LAST_GOOD_MAX = 500;
const lastGoodRates = new Map();

function weightBand(weightKg) {
    const w = Number(weightKg || 0);
    if (w <= 2) return Math.ceil(w / 0.25) * 0.25;
    if (w <= 10) return Math.ceil(w / 0.5) * 0.5;
    return Math.ceil(w);
}

function lastGoodKey(shopDomain, countryCode, weightKg) {
    return `${shopDomain}|${countryCode}|${weightBand(weightKg).toFixed(2)}`;
}

function hasRoutes(result) {
    return !!(result && Array.isArray(result.allRoutes) && result.allRoutes.length > 0);
}

function setLastGood(key, result) {
    if (!hasRoutes(result)) return;
    lastGoodRates.delete(key);
    if (lastGoodRates.size >= LAST_GOOD_MAX) {
        lastGoodRates.delete(lastGoodRates.keys().next().value);
    }
    lastGoodRates.set(key, { result, storedAt: Date.now() });
}

function getLastGood(key) {
    const hit = lastGoodRates.get(key);
    if (!hit) return null;
    if (Date.now() - hit.storedAt > LAST_GOOD_TTL_MS) {
        lastGoodRates.delete(key);
        return null;
    }
    return { result: hit.result, ageMs: Date.now() - hit.storedAt };
}

// Processing time before a parcel leaves the consolidation warehouse, in CALENDAR days
// (1 to 5 business days is about 2 to 7 calendar days). Michael, 14 Dec 2026: include it,
// so the checkout dates run from order day to door. It was 0 from 22 Oct, and order
// #161023 arrived on the last day of a transit-only window and the customer called it slow.
const PROCESSING_DAYS_MIN = 2;
const PROCESSING_DAYS_MAX = 5;   // Michael 14 Dec 2026: "Change it to 2-5 not 7 days"

// BuckyDrop's transit figures are CALENDAR days, not business days (Michael, 23 Oct 2026,
// from BuckyDrop's own shipping calculator, which labels every route plainly as "days":
// EMS "5~11 days", YunExpress Air Cargo "7~14 days"). Their API sends bare integers in
// minTimeInTransit/maxTimeInTransit with no unit anywhere, which is what led to the wrong
// guess on 22 Oct. Counting them as business days inflated every window by about 40% and
// pushed ocean freight out to 89 days.
//
// Shopify derives the "X to Y business days" wording on the checkout itself, by counting
// business days between now and the dates we send. So sending honest calendar-day dates
// makes BOTH the wording and the promise correct: ocean lands ~63 days out and Shopify
// words it as roughly 45 business days.
function addCalendarDays(date, days) {
    const d = new Date(date.getTime());
    d.setUTCDate(d.getUTCDate() + days);
    return d;
}

// Shopify words the window as business days counted from the shopper's own date. Counting
// from the UTC date put Australian and New Zealand shoppers a day out (it is already tomorrow
// there), so start from the destination's local date. Rough offsets are close enough for a day count.
const DEST_UTC_OFFSET_HOURS = {
    AU: 10, NZ: 12, JP: 9, KR: 9, CN: 8, HK: 8, TW: 8, SG: 8, MY: 8, PH: 8, ID: 7, TH: 7, VN: 7, IN: 5.5,
    AE: 4, SA: 3, QA: 3, IL: 2, ZA: 2, GB: 0, IE: 0, PT: 0, US: -5, CA: -5, MX: -6, BR: -3, AR: -3, CL: -4, CO: -5, PE: -5
};
function destinationToday(countryCode) {
    const cc = String(countryCode || '').toUpperCase();
    const off = cc in DEST_UTC_OFFSET_HOURS ? DEST_UTC_OFFSET_HOURS[cc] : 1;   // default: central Europe
    const local = new Date(Date.now() + off * 3600 * 1000);
    // noon UTC on the destination's calendar date, so the date part never shifts again
    return new Date(Date.UTC(local.getUTCFullYear(), local.getUTCMonth(), local.getUTCDate(), 12));
}

function shopifyDeliveryDate(date) {
    // Carrier service format, e.g. "2013-04-12 14:48:45 +0000"
    return date.toISOString().replace('T', ' ').replace(/\.\d{3}Z$/, ' +0000');
}

// Customer-facing names at checkout (Michael, 17 Nov 2026). Matched against the already-cleaned BuckyDrop name;
// first match wins. The import tax / duty notes were removed on 18 Nov (Michael: they may be scaring buyers off).
const CHECKOUT_NAMES = [
    [/Island/i, 'Island post'],   // US territories (23 Nov 2026), 15 to 28 days: not 'Express'
    [/DHL/i, 'DHL'],
    [/UPS/i, 'UPS'],
    [/FEDEX/i, 'FedEx'],
    [/^ePacket/i, 'Economy post'],
    [/Small Parcel|Air Mail/i, 'Standard post'],
    [/^EMS\b/i, 'EMS postal express'],
    [/Express Fast/i, 'Express air'],
    [/Economy Air Cargo|^Express Air Cargo$/i, 'Economy air'],
    [/Air Cargo|Air Freight/i, 'Standard air'],
    [/Ocean/i, 'Sea freight'],
];
// US territories (Michael, 23 Nov 2026): Shopify sends Puerto Rico as country US + province PR, and BuckyDrop's rate
// list does not filter by province, so checkout offered mainland-only lines. Parcel PG5122566717001 was returned from
// a line that "does not serve that destination". Territory addresses only get lines that deliver there: the Island
// lines ("delivery across the entire territory") and the couriers. Rated as country US + territory name, because
// BuckyDrop with country PR returns couriers only.
const US_TERRITORIES = { PR: 'Puerto Rico', VI: 'Virgin Islands', GU: 'Guam', AS: 'American Samoa', MP: 'Northern Mariana Islands' };
const TERRITORY_ROUTE_RE = /Island|UPS|DHL|FEDEX/i;
function usTerritory(dest) {
    if (!dest) return null;
    const cc = String(dest.country_code || dest.country || '').toUpperCase();
    if (US_TERRITORIES[cc]) return cc;
    if (cc !== 'US' && cc !== 'USA' && cc !== 'UNITED STATES') return null;
    const pc = String(dest.province_code || '').toUpperCase();
    if (US_TERRITORIES[pc]) return pc;
    const pn = String(dest.province || '').toLowerCase();
    const byName = Object.keys(US_TERRITORIES).find(k => US_TERRITORIES[k].toLowerCase() === pn || k.toLowerCase() === pn);
    if (byName) return byName;
    const zip = String(dest.postal_code || '').trim();
    if (/^00[679]\d\d/.test(zip)) return 'PR';           // 006xx, 007xx, 009xx
    if (/^008[0-5]\d/.test(zip)) return 'VI';             // 008xx
    if (/^969[1-3]\d/.test(zip)) return 'GU';             // 969xx
    return null;
}

// Does BuckyDrop's line cover the import taxes and duties (Michael, 1 Dec 2026)? From the raw carriage-list record:
// isTariffCover = 1, a "Duty-Prepaid" / "Prepaid Duties" line name, or a feature text saying the duties are prepaid or
// collected up front (EUB: 25% deposit; 4PX: 5% tax collected). Couriers say "the recipient must ... pay taxes".
// Anything unclear counts as excluded, so a buyer is never told duties are paid when they might not be.
function dutiesIncluded(route) {
    const r = (route && (route.route || route._debug_original_route)) || {};
    if (Number(r.isTariffCover) === 1) return true;
    const name = `${r.serviceName || ''} ${route.service_name || ''}`;
    if (/Duty-?Prepaid|Prepaid\s+Duties/i.test(name)) return true;
    const f = String(r.feature || '');
    if (/recipient (must|needs to)[^.]*pay taxes|customers? should bear/i.test(f)) return false;
    return /pre-?collected for customs duties|collected as tax|duties[^.]{0,40}prepaid|tax-?free line|duty-?free line/i.test(f);
}

function checkoutName(name) {
    const hit = CHECKOUT_NAMES.find(([re]) => re.test(name || ''));
    return hit ? hit[1] : name;
}

// Shipping credit (Michael, 17 Nov 2026): carts of US$200+ get US$25 off the two cheapest shipping options (free when
// one costs US$25 or less). The rest stay full price. Same day it was briefly all options, then the cheapest only.
const FREE_SHIP_MIN_USD = 200;
const FREE_SHIP_MAX_USD = 25;   // the discount, in USD
let fxToUsd = {};
async function rateToUsd(cur) {
    cur = String(cur || 'USD').toUpperCase();
    if (cur === 'USD') return 1;
    const hit = fxToUsd[cur];
    if (hit && Date.now() - hit.ts < 12 * 3600 * 1000) return hit.rate;
    try {
        const r = await axios.get(`https://api.frankfurter.app/latest?from=${cur}&to=USD`, { timeout: 5000 });
        const rate = r.data && r.data.rates && r.data.rates.USD;
        if (rate) fxToUsd[cur] = { rate, ts: Date.now() };
    } catch (e) {
        logger.warn(`FX ${cur}->USD failed: ${e.message}`);
    }
    return fxToUsd[cur] ? fxToUsd[cur].rate : null;   // unknown rate: no free shipping rather than a wrong one
}

function getCachedMetafields(productId) {
    const hit = metafieldCache.get(productId);
    if (!hit) return null;
    if (Date.now() > hit.expires) {
        metafieldCache.delete(productId);
        return null;
    }
    // Refresh recency for the crude LRU eviction below.
    metafieldCache.delete(productId);
    metafieldCache.set(productId, hit);
    return hit.metafields;
}

function setCachedMetafields(productId, metafields) {
    if (!productId || !Array.isArray(metafields) || metafields.length === 0) return;
    if (metafieldCache.size >= METAFIELD_CACHE_MAX) {
        // Map preserves insertion order, so the first key is the least recently used.
        const oldest = metafieldCache.keys().next().value;
        metafieldCache.delete(oldest);
    }
    metafieldCache.set(productId, { metafields, expires: Date.now() + METAFIELD_CACHE_TTL_MS });
}

/**
 * Pull the curated per-unit weight (kg) out of a product's metafields.
 *
 * The Shopify variant weight is unreliable across this catalogue - some SKUs
 * carry dimension values in the weight field, and roughly a quarter have no
 * weight at all - so `custom.weight_raw_kg_` is preferred when it is usable.
 * The metafield is a free-text field, hence the parsing and range check.
 *
 * Returns null when there is no usable value, meaning "fall back to variant".
 */
function weightKgFromMetafields(metafields) {
    if (!Array.isArray(metafields)) return null;

    const match = metafields.find(m =>
        (m.namespace === 'custom' || !m.namespace) &&
        ['weight_raw_kg_', 'weight_raw_kg', 'weight_raw'].includes(m.key)
    );
    if (!match) return null;

    // Match the number in place rather than stripping characters, so a leading
    // minus survives to be rejected below instead of silently becoming positive.
    const numeric = String(match.value).trim().match(/-?\d+(\.\d+)?/);
    if (!numeric) return null;
    const parsed = parseFloat(numeric[0]);
    // Reject blanks, zero, and anything heavier than a pallet - those are data
    // errors, and quoting on them is worse than using the variant weight.
    if (!Number.isFinite(parsed) || parsed <= 0 || parsed > 500) return null;

    return parsed;
}

/**
 * Pieces per cart line for pack products ("2 Pack", "10 Pack"). The weight
 * metafield is per piece, but about 920 products are sold as packs, so a
 * 2 Pack was quoted on one piece (board, 15 Oct 2026). Every pack variant is
 * named "<n> Pack" (the buckydrop.pack_qty metafield mirrors it), and Shopify
 * sends that in the line's name / variant_title. Single items return 1.
 */
function packQtyFromItem(item) {
    const text = [item && item.variant_title, item && item.name].filter(Boolean).join(' ');
    const m = text.match(/\b(\d{1,3})\s*-?\s*pack\b/i);
    const n = m ? parseInt(m[1], 10) : 1;
    return Number.isFinite(n) && n >= 1 && n <= 500 ? n : 1;
}

/**
 * Does weight_raw_kg_ already hold the whole pack? Two conventions are live
 * (found 21 Oct 2026 on a checkout quoting 6.6 kg for a 1.1 kg cart):
 *   - "(2 Pack)" filters (min_order_packs): metafield per piece, variant
 *     weight = n x piece. Multiply.
 *   - Laser builders (build_v2): metafield = the largest pack, and every
 *     variant carries that same weight. A "10 Pack" multiplied again is
 *     10x too heavy (D32 nozzle 10 pack 0.61 kg quoted as 6.1 kg).
 * The variant weight Shopify sends tells them apart: if it matches the
 * metafield rather than metafield x pack, the metafield is the pack.
 * No variant weight, or neither match: keep multiplying (old behaviour).
 */
function metafieldIsWholePack(metafieldKg, packQty, variantGramsPerUnit) {
    if (!(packQty > 1) || !(variantGramsPerUnit > 0) || !(metafieldKg > 0)) return false;
    const variantKg = variantGramsPerUnit / 1000;
    const near = (a, b) => Math.abs(a - b) <= 0.25 * Math.max(a, b);
    if (near(variantKg, metafieldKg * packQty)) return false;
    return near(variantKg, metafieldKg);
}

/**
 * The parcel box for the whole cart, in mm, as {length, width, height} with
 * length = width (ShippingService takes one diameter for both).
 *
 * This used to be the single largest item's size whatever the cart held. UPS
 * then billed #161011 (3 filters, 4 pieces) on the real 34.6 x 23.6 x 17.4 cm
 * carton, about 2.8 kg by volume, against a quote sized for the biggest
 * filter alone: about $11 under (Michael, 1 Nov 2026). Now, for 2 or more
 * pieces, each piece is a D x D x H block, the blocks are added up, and
 * PACKING_FACTOR allows for each part's own box and the gaps in the carton
 * (#161011: 7.8 L of parts went into a 14.2 L carton). The total is shaped
 * near a cube, never smaller than the largest piece. One piece: unchanged.
 *
 * lines: [{ d, h, pieces }] with d and h in mm (0 / missing = 100 mm, the
 * old default).
 */
const PACKING_FACTOR = 1.5;
function cartBoxMm(lines) {
    let maxD = 0, maxH = 0, vol = 0, pieces = 0;
    for (const l of lines) {
        const n = Math.max(0, Math.round(l.pieces || 0));
        if (!n) continue;
        const d = l.d > 0 ? l.d : 100, h = l.h > 0 ? l.h : 100;
        maxD = Math.max(maxD, d); maxH = Math.max(maxH, h);
        // small parts (under 0.25 L: windows, seals, nozzles) pack tight in bags, no box allowance
        const block = d * d * h;
        vol += block * n * (block >= 250000 ? PACKING_FACTOR : 1); pieces += n;
    }
    if (pieces <= 1) {
        return { length: maxD || 100, width: maxD || 100, height: maxH || 100 };
    }
    // tall parts lie side by side at their own height rather than forcing a cube
    const height = Math.max(maxH, Math.cbrt(vol));
    const side = Math.max(maxD, Math.sqrt(vol / height));
    return { length: Math.round(side), width: Math.round(side), height: Math.round(height) };
}

/**
 * Split-parcel pricing for heavy carts (Michael, 22 Nov 2026). See the call site in
 * /carrier-service. Pieces are packed into parcels of at most SPLIT_CAP_KG (a little
 * under Line-B's 9 kg so a heavier real carton still fits), then evened out.
 * Returns null when there is nothing to split: cart under the trigger, a single
 * piece over the cap (it cannot be split), or more than SPLIT_MAX_PARCELS parcels.
 */
const SPLIT_TRIGGER_KG = 9;
const SPLIT_CAP_KG = 8.5;
const SPLIT_MAX_PARCELS = 6;
function finishParcel(p) {
    const byDim = {};
    for (const it of p.items) {
        const key = `${it.d}x${it.h}`;
        byDim[key] = byDim[key] || { d: it.d, h: it.h, pieces: 0 };
        byDim[key].pieces++;
    }
    return { kg: p.kg, box: cartBoxMm(Object.values(byDim)) };
}
function packParcels(lines, capKg) {
    const pieces = [];
    for (const l of lines) {
        const n = Math.max(0, Math.round(l.pieces || 0));
        if (!n || !(l.kg > 0)) continue;
        const each = l.kg / n;
        for (let k = 0; k < n; k++) pieces.push({ kg: each, d: l.d, h: l.h });
    }
    if (!pieces.length || pieces.some(p => p.kg > capKg)) return null;
    pieces.sort((a, b) => b.kg - a.kg);
    const parcels = [];
    for (const p of pieces) {
        let target = parcels.find(x => x.kg + p.kg <= capKg + 1e-9);
        if (!target) { target = { kg: 0, items: [] }; parcels.push(target); }
        target.kg += p.kg; target.items.push(p);
    }
    // even them out: same number of parcels, as equal as the pieces allow
    // (three 7.2 kg parcels price better than 8.4 + 8.4 + 4.8 on most lines)
    const even = Array.from({ length: parcels.length }, () => ({ kg: 0, items: [] }));
    for (const p of pieces) {
        const lightest = even.reduce((a, b) => (b.kg < a.kg ? b : a));
        if (lightest.kg + p.kg > capKg + 1e-9) return parcels.map(finishParcel);
        lightest.kg += p.kg; lightest.items.push(p);
    }
    return even.map(finishParcel);
}
async function splitParcelRoutes({ shippingService, targetCountry, shopDomain, productInfo, lines, totalKg }) {
    if (!(totalKg > SPLIT_TRIGGER_KG)) return null;
    const parcels = packParcels(lines, SPLIT_CAP_KG);
    if (!parcels || parcels.length < 2 || parcels.length > SPLIT_MAX_PARCELS) return null;
    // identical parcels are priced once
    const groups = {};
    for (const p of parcels) {
        const key = `${p.kg.toFixed(2)}|${p.box.length}x${p.box.width}x${p.box.height}`;
        groups[key] = groups[key] || { parcel: p, count: 0 };
        groups[key].count++;
    }
    const priced = await Promise.all(Object.values(groups).map(async (g, i) => {
        if (i) await new Promise(r => setTimeout(r, 150 * i));
        const kg = +g.parcel.kg.toFixed(3);
        const rateKey = rateCacheKey(shopDomain, targetCountry.code, kg, g.parcel.box, productInfo, targetCountry.postcode);
        const cached = getCachedRates(rateKey);
        let res = cached ? cached.result : null;
        if (!res) {
            res = await shippingService.calculateProductShipping(
                { title: 'Split parcel', variants: [{ weight: kg, weight_unit: 'kg' }] },
                [
                    { namespace: 'custom', key: 'weight_raw_kg_', value: String(kg) },
                    { namespace: 'custom', key: 'height_raw', value: String(g.parcel.box.height) },
                    { namespace: 'custom', key: 'largest_diameter_raw', value: String(g.parcel.box.length) }
                ],
                targetCountry, 1);
            if (hasRoutes(res)) setCachedRates(rateKey, res);
        }
        return { count: g.count, routes: (res && res.allRoutes) || [] };
    }));
    // a route counts only if every parcel group can use it
    const nameOf = r => r.serviceName || r.service_name || r.channelName || r.channel_name || '';
    const sums = {};
    for (const g of priced) {
        const seen = new Set();
        for (const r of g.routes) {
            const name = nameOf(r);
            if (!name || r.available === false || !(Number(r.totalPrice) > 0) || seen.has(name)) continue;
            seen.add(name);
            const t = sums[name] || (sums[name] = { route: r, price: 0, charged: 0, actual: 0, groups: 0, minD: 0, maxD: 0 });
            t.price += Number(r.totalPrice) * g.count;
            t.charged += (Number(r.calculateWeight) || 0) * g.count;
            t.actual += (Number(r.parcelTotalWeight) || 0) * g.count;
            t.minD = Math.max(t.minD, Number(r.minTimeInTransit) || 0);
            t.maxD = Math.max(t.maxD, Number(r.maxTimeInTransit) || 0);
            t.groups++;
        }
    }
    const routes = Object.values(sums).filter(t => t.groups === priced.length).map(t => ({
        ...t.route,
        totalPrice: Math.round(t.price * 100) / 100,
        calculateWeight: t.charged || t.route.calculateWeight,
        parcelTotalWeight: t.actual || t.route.parcelTotalWeight,
        minTimeInTransit: t.minD || t.route.minTimeInTransit,
        maxTimeInTransit: t.maxD || t.route.maxTimeInTransit,
        splitParcels: parcels.length
    }));
    return { parcels, routes };
}
function mergeSplitRoutes(oneBox, splitRoutes) {
    const nameOf = r => r.serviceName || r.service_name || r.channelName || r.channel_name || '';
    const out = oneBox.slice();
    const added = [], replaced = [];
    for (const sr of splitRoutes) {
        const name = nameOf(sr);
        const i = out.findIndex(r => nameOf(r) === name);
        if (i < 0) { out.push(sr); added.push(name); continue; }
        const cur = out[i];
        if (cur.available === false || !(Number(cur.totalPrice) > 0) || Number(sr.totalPrice) < Number(cur.totalPrice)) {
            out[i] = sr; replaced.push(name);
        }
    }
    return { routes: out, added, replaced };
}

function addProcessingLog(message, data = null) {
    const logEntry = {
        timestamp: new Date().toISOString(),
        message: message,
        data: data || undefined
    };
    detailedProcessingLogs.push(logEntry);
    // Keep only last 500 logs (increased for detailed debugging)
    if (detailedProcessingLogs.length > 500) {
        detailedProcessingLogs.shift();
    }
    // Also log to console for immediate visibility
    console.log(`[PROCESSING LOG] ${logEntry.timestamp} - ${message}${data ? ' | Data: ' + JSON.stringify(data).substring(0, 200) : ''}`);
}

// Stub endpoints to prevent server crash - these need to be implemented
router.post('/calculate', async (req, res) => {
    res.status(501).json({ error: 'Endpoint not yet restored' });
});

router.post('/sync', async (req, res) => {
    res.status(501).json({ error: 'Endpoint not yet restored' });
});

/**
 * POST /api/shipping/recalculate-failed
 * Recalculate only shipping rates that failed (have assignedCode but no service/price)
 * Much faster than recalculating everything - only processes incomplete rates
 */
router.post('/recalculate-failed', async (req, res) => {
    try {
        const { shop, limit } = req.body;
        
        if (!shop) {
            return res.status(400).json({ error: 'Shop domain required' });
        }

        logger.info(`🔄 Starting recalculation of failed rates for shop: ${shop}`);

        // Use BuckyDrop config from environment variables (same as buckydrop.js route)
        const BUCKY_DROP_CONFIG = {
            APPCODE: process.env.BUCKY_DROP_APPCODE || "ae75dfea63cc39f6efe052af4a8b9dea",
            APPSECRET: process.env.BUCKY_DROP_APPSECRET || "8d8e3c046d6bf420b5999899786d8481",
            DOMAIN: "https://bdopenapi.buckydrop.com",
            API_PATH: "api/rest/v2/adapt/adaptation/logistics/channel-carriage-list",
        };

        const shippingService = new ShippingService(BUCKY_DROP_CONFIG);

        // Find products with incomplete rates (have assignedCode but missing service/price)
        // No limit - process all products with failed rates
        const products = await Product.find({ 
            shopDomain: shop,
            shippingProcessed: true,
            'shippingRates.0': { $exists: true }
        })
        .select('_id title variants shippingRates metafields')
        .lean();

        logger.info(`📦 Found ${products.length} products to check`);

        // Return immediately and process in background
        res.json({
            success: true,
            message: `Started background recalculation. Checking ${products.length} products for failed rates...`,
            status: 'processing',
            productsToCheck: products.length
        });

        // Process in background (don't await)
        (async () => {
            let totalFailedRates = 0;
            let totalRecalculated = 0;
            let totalSkipped = 0;
            const errors = [];
            let processedProducts = 0;

            try {
                // Process each product
                for (const product of products) {
            processedProducts++;
            if (processedProducts % 10 === 0) {
                logger.info(`📊 Progress: ${processedProducts}/${products.length} products checked, ${totalFailedRates} failed rates found, ${totalRecalculated} recalculated`);
            }
            if (!product.shippingRates || !Array.isArray(product.shippingRates)) {
                continue;
            }

            // Find failed rates for this product
            const failedRates = product.shippingRates.filter(rate => {
                // Has an assigned code
                const hasCode = rate.assignedCode !== null && rate.assignedCode !== undefined && rate.assignedCode !== '';
                
                // Missing service or price
                const hasService = rate.cheapService || rate.expressService;
                const hasPrice = (rate.cheapPriceUSD && rate.cheapPriceUSD > 0) || (rate.expressPriceUSD && rate.expressPriceUSD > 0);
                const isIncomplete = !hasService && !hasPrice;
                
                return hasCode && isIncomplete;
            });

            if (failedRates.length === 0) {
                continue; // Skip products with no failed rates
            }

            totalFailedRates += failedRates.length;

            // Recalculate each failed rate
            for (const failedRate of failedRates) {
                try {
                    // Build target country object from the failed rate
                    const targetCountry = {
                        name: failedRate.countryName || failedRate.country || 'Australia',
                        code: failedRate.countryCode || failedRate.country || 'AU',
                        postcode: failedRate.postcode || '',
                        province: failedRate.province || ''
                    };

                    // Get full product document (not lean) for calculation
                    const fullProduct = await Product.findById(product._id);
                    if (!fullProduct) {
                        errors.push({
                            productId: product._id,
                            title: product.title,
                            location: `${targetCountry.name} ${targetCountry.postcode}`,
                            error: 'Product not found'
                        });
                        continue;
                    }

                    // Calculate shipping for this specific location
                    logger.info(`  🔄 Recalculating: ${product.title} → ${targetCountry.name} ${targetCountry.postcode}`);
                    const result = await shippingService.calculateProductShipping(
                        fullProduct,
                        product.metafields || fullProduct.metafields,
                        targetCountry
                    );
                    logger.info(`  ✅ Calculated: ${product.title} → ${targetCountry.name} (Standard: $${result.maxCheapPriceUSD || 0}, Express: $${result.maxExpressPriceUSD || 0})`);
                    
                    // Small delay to avoid overwhelming the API
                    await new Promise(resolve => setTimeout(resolve, 100));

                    // Find the matching rate in the product's shippingRates array
                    const rateIndex = fullProduct.shippingRates.findIndex(r => 
                        (r.countryName || r.country) === targetCountry.name &&
                        (r.postcode || '') === (targetCountry.postcode || '') &&
                        (r.province || '') === (targetCountry.province || '')
                    );

                    if (rateIndex >= 0) {
                        // Update the rate with new data
                        const rate = fullProduct.shippingRates[rateIndex];
                        rate.cheapService = result.cheapService || '';
                        rate.expressService = result.expressService || '';
                        rate.cheapPriceUSD = result.maxCheapPriceUSD || 0;
                        rate.expressPriceUSD = result.maxExpressPriceUSD || 0;
                        rate.cheapOption = result.cheapOption || null;
                        rate.expressOption = result.expressOption || null;
                        
                        // Update days if available
                        if (result.cheapOption && result.cheapOption.days) {
                            rate.cheapDays = result.cheapOption.days;
                        }
                        if (result.expressOption && result.expressOption.days) {
                            rate.expressDays = result.expressOption.days;
                        }

                        await fullProduct.save();
                        totalRecalculated++;
                    } else {
                        errors.push({
                            productId: product._id,
                            title: product.title,
                            location: `${targetCountry.name} ${targetCountry.postcode}`,
                            error: 'Rate not found in product'
                        });
                    }

                } catch (error) {
                    errors.push({
                        productId: product._id,
                        title: product.title,
                        location: `${failedRate.countryName || failedRate.country} ${failedRate.postcode || ''}`,
                        error: error.message
                    });
                    logger.error(`Error recalculating rate for product ${product._id}:`, error);
                }
                }
            }

            logger.info(`✅ Recalculation complete: ${totalRecalculated} rates recalculated, ${totalFailedRates} failed rates found`);
            logger.info(`📊 Final stats: ${processedProducts} products processed, ${totalFailedRates} failed rates found, ${totalRecalculated} recalculated, ${errors.length} errors`);
        } catch (bgError) {
            logger.error('Background recalculation error:', bgError);
        }
        })();

    } catch (error) {
        logger.error('Recalculate failed rates error:', error);
        res.status(500).json({ error: 'Failed to recalculate failed rates', details: error.message });
    }
});

/**
 * POST /api/shipping/assign-codes
 * Assign ONE unique code per PRODUCT (not per location)
 * Products with similar shipping characteristics get the same code
 */
router.post('/assign-codes', async (req, res) => {
    try {
        const { shop } = req.body;
        
        if (!shop) {
            return res.status(400).json({ error: 'Shop domain required' });
        }

        logger.info(`🔢 Starting code assignment for shop: ${shop}`);

        // Get all products with shipping rates
        const products = await Product.find({ 
            shopDomain: shop,
            shippingProcessed: true,
            'shippingRates.0': { $exists: true }
        }).select('shippingRates').lean();

        logger.info(`📦 Found ${products.length} products with shipping rates`);

        // Helper: Get normalized price tier
        const getPriceTier = (price) => {
            if (!price || price <= 0) return 0;
            // Group prices into tiers (e.g., 0-5, 5-10, 10-20, etc.)
            if (price < 5) return Math.floor(price);
            if (price < 10) return Math.floor(price);
            if (price < 20) return Math.floor(price / 2) * 2;
            if (price < 50) return Math.floor(price / 5) * 5;
            return Math.floor(price / 10) * 10;
        };

        // Map to store unique product characteristics: key = price tiers + services, value = code
        const codeMap = new Map();
        let nextCode = 1;

        // First pass: analyze each product and create a signature based on its shipping characteristics
        const productSignatures = [];
        
        for (const product of products) {
            if (!product.shippingRates || !Array.isArray(product.shippingRates) || product.shippingRates.length === 0) {
                continue;
            }

            // Collect all price tiers and services across all locations for this product
            const cheapTiers = new Set();
            const expressTiers = new Set();
            const cheapServices = new Set();
            const expressServices = new Set();
            
            product.shippingRates.forEach(rate => {
                if (rate.cheapPriceUSD && rate.cheapPriceUSD > 0) {
                    const tier = getPriceTier(rate.cheapPriceUSD);
                    cheapTiers.add(tier);
                    if (rate.cheapService) cheapServices.add(rate.cheapService);
                }
                if (rate.expressPriceUSD && rate.expressPriceUSD > 0) {
                    const tier = getPriceTier(rate.expressPriceUSD);
                    expressTiers.add(tier);
                    if (rate.expressService) expressServices.add(rate.expressService);
                }
            });

            // Create signature: sorted price tiers + most common services
            const cheapTiersArray = Array.from(cheapTiers).sort((a, b) => a - b);
            const expressTiersArray = Array.from(expressTiers).sort((a, b) => a - b);
            const cheapServicesArray = Array.from(cheapServices).sort();
            const expressServicesArray = Array.from(expressServices).sort();
            
            // Create unique key based on product's shipping characteristics (not location)
            const signature = `${cheapTiersArray.join(',')}|${expressTiersArray.join(',')}|${cheapServicesArray.join(',')}|${expressServicesArray.join(',')}`;
            
            productSignatures.push({
                productId: product._id,
                signature: signature,
                ratesCount: product.shippingRates.length
            });
        }

        logger.info(`📊 Found ${productSignatures.length} products to assign codes`);

        // Assign codes to unique product signatures
        const codeAssignments = new Map();
        for (const ps of productSignatures) {
            if (!codeAssignments.has(ps.signature)) {
                codeAssignments.set(ps.signature, nextCode++);
            }
        }

        logger.info(`🔢 Generated ${codeAssignments.size} unique codes for products`);

        // Second pass: update ALL shipping rates for each product with the same code
        let assignedCount = 0;
        let totalRatesAssigned = 0;
        const errors = [];

        for (const ps of productSignatures) {
            try {
                const code = codeAssignments.get(ps.signature);
                
                // Update ALL shipping rates for this product with the same code
                const updateOps = {};
                // We need to update all rates, but we don't know the exact count
                // So we'll use a different approach: update the product document directly
                
                // Get the product to update all rates
                const product = await Product.findById(ps.productId);
                if (!product) {
                    errors.push({
                        title: `Product ${ps.productId}`,
                        error: 'Product not found'
                    });
                    continue;
                }

                // Update all shipping rates for this product
                if (product.shippingRates && Array.isArray(product.shippingRates)) {
                    product.shippingRates.forEach((rate, index) => {
                        rate.assignedCode = code;
                    });
                    
                    await product.save();
                    assignedCount++;
                    totalRatesAssigned += product.shippingRates.length;
                }
            } catch (error) {
                errors.push({
                    title: `Product ${ps.productId}`,
                    error: error.message
                });
                logger.error(`Error updating product ${ps.productId}:`, error);
            }
        }

        logger.info(`✅ Code assignment complete: ${assignedCount} products, ${totalRatesAssigned} rates, ${codeAssignments.size} unique codes`);

        res.json({
            success: true,
            assignedCount: assignedCount,
            totalRatesAssigned: totalRatesAssigned,
            uniqueCodesGenerated: codeAssignments.size,
            errors: errors.length > 0 ? errors : undefined
        });

    } catch (error) {
        logger.error('Assign codes error:', error);
        res.status(500).json({ error: 'Failed to assign codes', details: error.message });
    }
});

router.post('/update-weights', async (req, res) => {
    res.status(501).json({ error: 'Endpoint not yet restored' });
});

router.post('/unprocess', async (req, res) => {
    res.status(501).json({ error: 'Endpoint not yet restored' });
});

router.post('/delete-rates', async (req, res) => {
    res.status(501).json({ error: 'Endpoint not yet restored' });
});

/**
 * GET /api/shipping/rates
 * Get all shipping rates data for CSV export - COMPLETELY REBUILT
 * Returns one row per unique location-code combination
 */
router.get('/rates', async (req, res) => {
    try {
        const { shop } = req.query;
        
        if (!shop) {
            return res.status(400).json({ error: 'Shop domain required' });
        }

        logger.info(`📊 Starting shipping rates export for shop: ${shop}`);

        // Count total products first
        const totalProducts = await Product.countDocuments({ 
            shopDomain: shop,
            shippingProcessed: true,
            'shippingRates.0': { $exists: true }
        });
        
        logger.info(`📦 Found ${totalProducts} products with shipping rates - processing in batches`);

        // Helper: Round price UP to nearest tier for grouping (MORE AGGRESSIVE)
        // Always round UP to ensure we don't underestimate shipping costs
        const roundToPriceTier = (price) => {
            if (!price || price <= 0) return 0;
            // Much broader tiers to group more rates together
            if (price < 10) {
                return 10; // All prices < $10 grouped together
            } else if (price < 25) {
                return Math.ceil(price / 5) * 5; // Round UP to nearest $5
            } else if (price < 50) {
                return Math.ceil(price / 10) * 10; // Round UP to nearest $10
            } else if (price < 100) {
                return Math.ceil(price / 25) * 25; // Round UP to nearest $25
            } else {
                return Math.ceil(price / 50) * 50; // Round UP to nearest $50 for higher prices
            }
        };

        // Helper: Round days to nearest tier (MORE AGGRESSIVE)
        const roundToDayTier = (days) => {
            if (!days || days <= 0) return 0;
            // Round to nearest 10 days for broader grouping
            return Math.round(days / 10) * 10;
        };

        // Map: key = "country|province|postcode|standardService|standardPriceTier|expressService|expressPriceTier", value = aggregated data
        const map = new Map();

        let totalRates = 0;
        let ratesWithCodes = 0;
        const batchSize = 100; // Process 100 products at a time

        // Process products in batches to avoid memory issues
        for (let skip = 0; skip < totalProducts; skip += batchSize) {
            logger.info(`📦 Processing batch: ${skip + 1} to ${Math.min(skip + batchSize, totalProducts)} of ${totalProducts}`);
            
            const products = await Product.find({ 
                shopDomain: shop,
                shippingProcessed: true,
                'shippingRates.0': { $exists: true }
            })
            .select('shippingRates')
            .skip(skip)
            .limit(batchSize)
            .lean();

            // Process each product in this batch
            for (const product of products) {
                if (!product.shippingRates || !Array.isArray(product.shippingRates)) {
                    continue;
                }

                // Process each shipping rate
                for (const rate of product.shippingRates) {
                totalRates++;

                // Get code
                let code = null;
                if (rate.assignedCode !== null && rate.assignedCode !== undefined && rate.assignedCode !== '') {
                    const codeNum = Number(rate.assignedCode);
                    if (!isNaN(codeNum) && codeNum > 0) {
                        code = codeNum;
                        ratesWithCodes++;
                    }
                }

                // Skip if no code
                if (code === null || code === 0) {
                    continue;
                }

                // Get location
                const country = rate.countryName || 'Unknown';
                const countryCode = rate.countryCode || '';
                const province = rate.province || '';
                const postcode = rate.postcode || '';

                // Get services
                const standardService = rate.cheapService || '';
                const expressService = rate.expressService || '';

                // Get prices
                const standardPrice = rate.cheapPriceUSD || 0;
                const expressPrice = rate.expressPriceUSD || 0;
                
                // Don't skip - include all rates with codes, even if shipping data is incomplete
                // This ensures codes appear in all countries where products with that code ship

                // Get price tiers (only if we have valid prices)
                const standardPriceTier = standardPrice > 0 ? roundToPriceTier(standardPrice) : 0;
                const expressPriceTier = expressPrice > 0 ? roundToPriceTier(expressPrice) : 0;

                // Create unique key: location + code (each code gets its own row per location)
                // This ensures all 1008 codes are represented in the CSV
                const key = `${countryCode || country}|${province}|${postcode}|${code}`;

                // Get or create entry
                if (!map.has(key)) {
                    map.set(key, {
                        country: country,
                        countryCode: countryCode,
                        province: province,
                        postcode: postcode,
                        codes: [], // Track all codes for this rate combination
                        standardServices: [],
                        standardPrices: [],
                        standardMinDays: null,
                        standardMaxDays: null,
                        expressServices: [],
                        expressPrices: [],
                        expressMinDays: null,
                        expressMaxDays: null
                    });
                }

                const entry = map.get(key);

                // Track code (keep lowest later)
                if (code > 0 && !entry.codes.includes(code)) {
                    entry.codes.push(code);
                }

                // Add standard/economy data
                if (rate.cheapService && !entry.standardServices.includes(rate.cheapService)) {
                    entry.standardServices.push(rate.cheapService);
                }
                if (rate.cheapPriceUSD !== null && rate.cheapPriceUSD !== undefined && !isNaN(rate.cheapPriceUSD) && rate.cheapPriceUSD > 0) {
                    entry.standardPrices.push(Number(rate.cheapPriceUSD));
                }
                if (rate.cheapOption?.minTimeInTransit !== null && rate.cheapOption?.minTimeInTransit !== undefined) {
                    const days = Number(rate.cheapOption.minTimeInTransit);
                    if (!isNaN(days) && (entry.standardMinDays === null || days < entry.standardMinDays)) {
                        entry.standardMinDays = days;
                    }
                }
                if (rate.cheapOption?.maxTimeInTransit !== null && rate.cheapOption?.maxTimeInTransit !== undefined) {
                    const days = Number(rate.cheapOption.maxTimeInTransit);
                    if (!isNaN(days) && (entry.standardMaxDays === null || days > entry.standardMaxDays)) {
                        entry.standardMaxDays = days;
                    }
                }

                // Add express data
                if (rate.expressService && !entry.expressServices.includes(rate.expressService)) {
                    entry.expressServices.push(rate.expressService);
                }
                if (rate.expressPriceUSD !== null && rate.expressPriceUSD !== undefined && !isNaN(rate.expressPriceUSD) && rate.expressPriceUSD > 0) {
                    entry.expressPrices.push(Number(rate.expressPriceUSD));
                }
                if (rate.expressOption?.minTimeInTransit !== null && rate.expressOption?.minTimeInTransit !== undefined) {
                    const days = Number(rate.expressOption.minTimeInTransit);
                    if (!isNaN(days) && (entry.expressMinDays === null || days < entry.expressMinDays)) {
                        entry.expressMinDays = days;
                    }
                }
                if (rate.expressOption?.maxTimeInTransit !== null && rate.expressOption?.maxTimeInTransit !== undefined) {
                    const days = Number(rate.expressOption.maxTimeInTransit);
                    if (!isNaN(days) && (entry.expressMaxDays === null || days > entry.expressMaxDays)) {
                        entry.expressMaxDays = days;
                    }
                }
                }
            }
        }

        logger.info(`📊 Processed ${totalRates} rates, ${ratesWithCodes} with codes, created ${map.size} unique rate combinations (grouped by service + price tier)`);

        // Debug: Check code distribution
        const locationCounts = {};
        map.forEach((entry, key) => {
            const locKey = `${entry.country}|${entry.province}|${entry.postcode}`;
            if (!locationCounts[locKey]) {
                locationCounts[locKey] = new Set();
            }
            // Add all codes for this location
            entry.codes.forEach(code => {
                if (code > 0) {
                    locationCounts[locKey].add(code);
                }
            });
        });
        
        logger.info(`📊 Sample location code counts (after grouping):`);
        Object.keys(locationCounts).slice(0, 10).forEach(loc => {
            const codes = Array.from(locationCounts[loc]).sort((a, b) => a - b);
            logger.info(`  ${loc}: ${codes.length} unique codes - ${codes.slice(0, 20).join(', ')}${codes.length > 20 ? '...' : ''}`);
        });
        
        // Specifically check Australia ACT 2600
        const ausAct2600 = locationCounts['Australia|ACT|2600'];
        if (ausAct2600) {
            const codes = Array.from(ausAct2600).sort((a, b) => a - b);
            logger.info(`📊 Australia ACT 2600: ${codes.length} unique codes after grouping - ${codes.join(', ')}`);
        }
        
        // Debug: Check code distribution by code number (how many locations per code)
        const codeLocationCounts = {};
        map.forEach((entry, key) => {
            entry.codes.forEach(code => {
                if (code > 0) {
                    if (!codeLocationCounts[code]) {
                        codeLocationCounts[code] = new Set();
                    }
                    const locKey = `${entry.country}|${entry.province}|${entry.postcode}`;
                    codeLocationCounts[code].add(locKey);
                }
            });
        });
        
        // Log sample codes (including code 10)
        const sampleCodes = [10, 2, 15, 38, 39, 48];
        sampleCodes.forEach(code => {
            if (codeLocationCounts[code]) {
                const locations = Array.from(codeLocationCounts[code]);
                logger.info(`📊 Code ${code}: appears in ${locations.length} locations - ${locations.slice(0, 10).join(', ')}${locations.length > 10 ? '...' : ''}`);
            } else {
                logger.info(`📊 Code ${code}: NOT FOUND in any locations`);
            }
        });
        
        // Also check BEFORE filtering to see if code 10 rates are being filtered out
        const code10BeforeFilter = [];
        map.forEach((entry, key) => {
            if (entry.codes.includes(10)) {
                code10BeforeFilter.push({
                    key: key,
                    country: entry.country,
                    province: entry.province,
                    postcode: entry.postcode,
                    hasStandardService: entry.standardServices && entry.standardServices.length > 0,
                    hasExpressService: entry.expressServices && entry.expressServices.length > 0,
                    hasStandardPrice: entry.standardPrices && entry.standardPrices.some(p => p > 0),
                    hasExpressPrice: entry.expressPrices && entry.expressPrices.some(p => p > 0)
                });
            }
        });
        logger.info(`📊 Code 10 BEFORE filtering: ${code10BeforeFilter.length} entries`);
        code10BeforeFilter.slice(0, 5).forEach(entry => {
            logger.info(`  - ${entry.country}|${entry.province}|${entry.postcode} - std: ${entry.hasStandardService}/${entry.hasStandardPrice}, exp: ${entry.hasExpressService}/${entry.hasExpressPrice}`);
        });

        // Convert to array and format - FILTER OUT entries without codes OR without shipping data
        const beforeFilter = Array.from(map.values());
        logger.info(`📊 Before filtering: ${beforeFilter.length} entries in map`);
        
        const results = beforeFilter
            .filter(entry => {
                // Must have at least one code
                if (!entry.codes || entry.codes.length === 0) {
                    return false;
                }
                
                // Include all entries with codes, even if shipping data is incomplete
                // This ensures codes appear in all countries where products with that code ship
                // (Previously filtered out entries without service/price, but that hid codes in some countries)
                return true;
            });
        
        logger.info(`📊 After filtering: ${results.length} entries (filtered out ${beforeFilter.length - results.length})`);
        
        const formattedResults = results.map(entry => {
                // Most common service
                const getMostCommon = (arr) => {
                    if (!arr || arr.length === 0) return '';
                    const counts = {};
                    arr.forEach(item => {
                        if (item) counts[item] = (counts[item] || 0) + 1;
                    });
                    return Object.keys(counts).reduce((a, b) => counts[a] > counts[b] ? a : b, '');
                };

                // Get maximum price (not range)
                const getMaxPrice = (prices) => {
                    if (!prices || prices.length === 0) {
                        return null;
                    }
                    const valid = prices.filter(p => p > 0);
                    if (valid.length === 0) {
                        return null;
                    }
                    return Math.max(...valid);
                };

                // Get lowest code from merged codes
                const lowestCode = entry.codes && entry.codes.length > 0 
                    ? Math.min(...entry.codes.filter(c => c > 0))
                    : null;

                const standardService = getMostCommon(entry.standardServices);
                const expressService = getMostCommon(entry.expressServices);
                const standardPrice = getMaxPrice(entry.standardPrices);
                const expressPrice = getMaxPrice(entry.expressPrices);

                return {
                    country: entry.country || '',
                    countryCode: entry.countryCode || '',
                    province: entry.province || '',
                    postcode: entry.postcode || '',
                    standardService: standardService || '',
                    standardPrice: standardPrice !== null && standardPrice !== undefined ? standardPrice : null, // Single max price, not range
                    standardMinDays: entry.standardMinDays !== null && entry.standardMinDays !== undefined ? entry.standardMinDays : null,
                    standardMaxDays: entry.standardMaxDays !== null && entry.standardMaxDays !== undefined ? entry.standardMaxDays : null,
                    expressService: expressService || '',
                    expressPrice: expressPrice !== null && expressPrice !== undefined ? expressPrice : null, // Single max price, not range
                    expressMinDays: entry.expressMinDays !== null && entry.expressMinDays !== undefined ? entry.expressMinDays : null,
                    expressMaxDays: entry.expressMaxDays !== null && entry.expressMaxDays !== undefined ? entry.expressMaxDays : null,
                    uniqueCode: lowestCode ? String(lowestCode) : '' // Lowest code from merged codes
                };
            });

        // No additional grouping needed - we already grouped by location + code
        // Each code per location gets its own row
        let groupedResults = formattedResults;

        // Sort by country, then code
        groupedResults.sort((a, b) => {
            if (a.country !== b.country) {
                return a.country.localeCompare(b.country);
            }
            const codeA = Number(a.uniqueCode) || 0;
            const codeB = Number(b.uniqueCode) || 0;
            return codeA - codeB;
        });

        // Debug logging
        const codesByCountry = {};
        groupedResults.forEach(r => {
            if (!codesByCountry[r.country]) {
                codesByCountry[r.country] = new Set();
            }
            codesByCountry[r.country].add(r.uniqueCode);
        });
        
        logger.info(`📊 Results: ${formattedResults.length} rows (grouped by location + code, no additional merging)`);
        Object.keys(codesByCountry).slice(0, 5).forEach(country => {
            const codes = Array.from(codesByCountry[country]).sort((a, b) => Number(a) - Number(b));
            logger.info(`  ${country}: ${codes.length} unique codes - ${codes.slice(0, 10).join(', ')}${codes.length > 10 ? '...' : ''}`);
        });

        res.json({ 
            success: true, 
            data: groupedResults, 
            count: groupedResults.length
        });

    } catch (error) {
        logger.error('Get rates error:', error);
        res.status(500).json({ error: 'Failed to get rates', details: error.message });
    }
});

/**
 * POST /api/shipping/carrier-service
 * Carrier Calculated Shipping callback endpoint
 * Shopify calls this during checkout to get real-time shipping rates
 */
// CRITICAL: Allow ngrok browser warning bypass
// CRITICAL: Shopify now sends JSON (format: 'json'), not XML
router.post('/carrier-service', express.json({ limit: '10mb' }), quoteLog.capture(() => fxCache.rate), (req, res, next) => {
    // Disable compression for this response
    res.set('Content-Encoding', 'identity');
    res.set('ngrok-skip-browser-warning', 'true');
    console.log('🔵 MIDDLEWARE: Request received at /carrier-service');
    console.log('🔵 MIDDLEWARE: Method:', req.method);
    console.log('🔵 MIDDLEWARE: URL:', req.url);
    next();
}, async (req, res) => {
    
    const startTime = Date.now();
    console.log('🚨🚨🚨 CARRIER SERVICE REQUEST RECEIVED 🚨🚨🚨');
    console.log(`Shop: ${req.query.shop || 'unknown'}`);
    console.log(`Destination: ${req.body.rate?.destination?.country_code || req.body.rate?.destination?.country || 'unknown'}`);
    console.log(`Body keys: ${Object.keys(req.body).join(', ')}`);
    console.log(`🔍 ABOUT TO ENTER TRY BLOCK`);
    addProcessingLog(`🚨 CARRIER SERVICE REQUEST RECEIVED`);
    addProcessingLog(`   Shop: ${req.query.shop || 'unknown'}`);
    addProcessingLog(`   Destination: ${req.body.rate?.destination?.country_code || req.body.rate?.destination?.country || 'unknown'}`);
    addProcessingLog(`🔍 ABOUT TO ENTER TRY BLOCK`);
    logger.info(`📦 Carrier service request: ${req.query.shop || 'unknown'} → ${req.body.rate?.destination?.country_code || 'unknown'}`);
    try {
        console.log(`✅ ENTERED TRY BLOCK`);
        addProcessingLog(`✅ ENTERED TRY BLOCK`);
        const shopDomain = req.query.shop || req.headers['x-shopify-shop-domain'] || req.headers['x-shopify-shop_domain'];
        addProcessingLog(`🔍 Shop domain check: ${shopDomain || 'NOT FOUND'}`);
        addProcessingLog(`   Query.shop: ${req.query.shop || 'undefined'}`);
        addProcessingLog(`   Header x-shopify-shop-domain: ${req.headers['x-shopify-shop-domain'] || 'undefined'}`);
        
        if (!shopDomain) {
            addProcessingLog(`❌ ERROR: No shop domain found - returning 400`);
            logger.error('Carrier service called without shop domain');
            logger.error(`  Query: ${JSON.stringify(req.query)}`);
            logger.error(`  Headers keys: ${Object.keys(req.headers).join(', ')}`);
            logger.error(`  X-Shopify-Shop-Domain header: ${req.headers['x-shopify-shop-domain']}`);
            return res.status(400).json({ error: 'Shop domain required' });
        }
        
        addProcessingLog(`✅ Shop domain found: ${shopDomain}`);

        addProcessingLog(`✅ Shop domain: ${shopDomain}`);
        logger.info(`📦 Carrier service request from shop: ${shopDomain}`);
        logger.info(`📥 Full JSON body: ${JSON.stringify(req.body, null, 2)}`);
        addProcessingLog(`📥 Parsing request body...`, {
            bodyKeys: Object.keys(req.body),
            hasRate: !!req.body.rate,
            rateKeys: req.body.rate ? Object.keys(req.body.rate) : null
        });
        
        // Parse JSON request from Shopify (format: 'json')
        // Shopify sends: { rate: { origin: {...}, destination: {...}, items: {...}, currency: "AUD" } }
        const rateData = req.body.rate || req.body;
        const destination = rateData.destination || {};
        
        addProcessingLog(`🌍 Destination parsed`, {
            country: destination.country_code || destination.country || 'N/A',
            province: destination.province || 'N/A',
            postalCode: destination.postal_code || 'N/A',
            city: destination.city || 'N/A'
        });
        
        // Get currency from Shopify request
        // Shopify sometimes sends USD even when checkout is in GBP, so detect from destination country
        let checkoutCurrency = rateData.currency || 'AUD';
        
        // Override currency based on destination country if Shopify sent wrong currency
        const destCountry = destination.country_code || destination.country || '';
        if (destCountry === 'GB' && checkoutCurrency === 'USD') {
            // Shopify sent USD but destination is UK - use GBP
            checkoutCurrency = 'GBP';
            logger.info(`  ⚠️ Shopify sent USD but destination is GB - overriding to GBP`);
            addProcessingLog(`⚠️ Currency override: USD → GBP (destination: GB)`);
        } else if (destCountry === 'GB' && !checkoutCurrency) {
            checkoutCurrency = 'GBP';
            addProcessingLog(`ℹ️ Currency set to GBP (destination: GB, no currency in request)`);
        }
        
        logger.info(`  Checkout currency: ${checkoutCurrency} (from request: ${rateData.currency || 'none'}, destination: ${destCountry})`);
        addProcessingLog(`💰 Currency determined: ${checkoutCurrency}`, {
            fromRequest: rateData.currency || 'none',
            destination: destCountry,
            finalCurrency: checkoutCurrency
        });
        
        // Items in JSON format - can be array or object with item property
        let items = rateData.items || null;
        
        logger.info(`Rate data keys: ${Object.keys(rateData)}`);
        logger.info(`Items type: ${items ? typeof items : 'null'}`);
        logger.info(`Items: ${items ? JSON.stringify(items).substring(0, 2000) : 'null'}`);
        
        addProcessingLog(`📦 Items structure`, {
            itemsType: items ? typeof items : 'null',
            isArray: Array.isArray(items),
            hasItemProperty: items && typeof items === 'object' ? !!items.item : false,
            itemsCount: Array.isArray(items) ? items.length : (items && items.item ? (Array.isArray(items.item) ? items.item.length : 1) : 0)
        });
        
        // Handle JSON items format
        let itemArray = [];
        
        if (items) {
            // If items is an array, use it directly
            if (Array.isArray(items)) {
                itemArray = items;
            }
            // If items has an 'item' property (array or single object)
            else if (items.item) {
                if (Array.isArray(items.item)) {
                    itemArray = items.item;
                } else if (typeof items.item === 'object') {
                    itemArray = [items.item];
                }
            }
            // If items is a single object, wrap it in array
            else if (typeof items === 'object') {
                itemArray = [items];
            }
        }
        
        logger.info(`Raw itemArray length: ${itemArray.length}`);
        
        // Extract product_id from items - Shopify JSON uses 'product_id' or 'variant_id'
        const processedItems = [];
        for (const item of itemArray) {
            // Extract product_id and variant_id from JSON format
            let productId = item.product_id || item['product-id'] || null;
            let variantId = item.variant_id || item['variant-id'] || null;
            let quantity = item.quantity || 1;
            let grams = item.grams || 0;
            let name = item.name || '';
            
            // Convert to numbers/strings
            productId = productId ? String(productId) : null;
            variantId = variantId ? String(variantId) : null;
            quantity = parseInt(quantity) || 1;
            grams = parseInt(grams) || 0;
            name = String(name || '');
            
            if (productId || variantId) {
                logger.info(`  Found item: product-id=${productId}, variant-id=${variantId}, quantity=${quantity}, grams=${grams}`);
                processedItems.push({
                    product_id: productId || variantId,
                    variant_id: variantId || productId,
                    quantity: quantity,
                    grams: grams,
                    name: name
                });
            } else if (grams > 0) {
                // No ids, but a real weight. Dropping these emptied the cart and
                // quoted a 0 kg parcel, which is what made /probe report the same
                // freight at every weight. Without ids there is no metafield
                // lookup, so the cart's own grams are used.
                logger.info(`  Item without ids, using cart weight: quantity=${quantity}, grams=${grams}`);
                processedItems.push({
                    product_id: null,
                    variant_id: null,
                    quantity: quantity,
                    grams: grams,
                    name: name
                });
            } else {
                logger.warn(`  Item missing product_id, variant_id and weight: ${JSON.stringify(item).substring(0, 200)}`);
            }
        }
        
        logger.info(`Processed items count: ${processedItems.length}`);
        addProcessingLog(`📦 Processed ${processedItems.length} items from cart`, {
            items: processedItems.map(item => ({
                name: item.name,
                productId: item.product_id,
                variantId: item.variant_id,
                quantity: item.quantity,
                grams: item.grams,
                weightKg: ((item.grams || 0) / 1000 * (item.quantity || 1)).toFixed(3)
            }))
        });
        
        // Use processed items
        itemArray = processedItems;

        logger.info(`  Destination: ${destination.country || 'N/A'}, ${destination.postal_code || 'N/A'}`);
        addProcessingLog(`🌍 Destination: ${destination.country || 'N/A'}`, {
            country: destination.country_code || destination.country || 'N/A',
            province: destination.province || 'N/A',
            postalCode: destination.postal_code || 'N/A',
            city: destination.city || 'N/A'
        });
        logger.info(`  Items in cart: ${itemArray.length}`);

        // Get shop data (for product data lookup)
        // Note: This endpoint is called by Shopify directly, so we don't need access token here
        // We just need to look up products from our database
        const shopData = await Shop.findOne({ domain: shopDomain });
        if (!shopData) {
            logger.warn(`Shop ${shopDomain} not found in database - carrier service may not be fully configured`);
        }

        // Initialize BuckyDrop service
        const BUCKY_DROP_CONFIG = {
            APPCODE: process.env.BUCKY_DROP_APPCODE || "ae75dfea63cc39f6efe052af4a8b9dea",
            APPSECRET: process.env.BUCKY_DROP_APPSECRET || "8d8e3c046d6bf420b5999899786d8481",
            DOMAIN: "https://bdopenapi.buckydrop.com",
            API_PATH: "api/rest/v2/adapt/adaptation/logistics/channel-carriage-list",
        };
        const shippingService = new ShippingService(BUCKY_DROP_CONFIG);

        // Use comprehensive country mapping for all ISO 3166-1 alpha-2 codes
        const { getCountryMapping } = require('../utils/countryMapping');

        // Reuse destCountry from above (line 790) - use country_code if available, otherwise country, default to 'AU'
        const destCountryForMapping = destCountry || destination.country || 'AU';
        const countryInfo = getCountryMapping(destCountryForMapping);
        
        const targetCountry = {
            name: countryInfo.name,
            code: countryInfo.code,
            buckyDropName: countryInfo.buckyDropName, // Include buckyDropName for US -> USA
            postcode: destination.postal_code || '',
            province: destination.province || '',
            provinceCode: destination.province_code || '',
            address: destination.address1 || '',
        };
        const territory = usTerritory(destination);
        if (territory === 'PR') {
            // Michael, 23 Nov 2026: Puerto Rico gets BuckyDrop's own "USA-Puerto Rico" destination rates, the same list
            // BuckyDrop shows when the parcel is booked (orders sync there as USA-Puerto Rico). Today that is UPS only.
            targetCountry.name = 'Puerto Rico';
            targetCountry.code = 'PR';
            targetCountry.buckyDropName = 'USA-Puerto Rico';
            targetCountry.province = '';
            targetCountry.provinceCode = '';
            logger.info(`  🏝️ Puerto Rico: rating as BuckyDrop USA-Puerto Rico`);
            addProcessingLog(`🏝️ Puerto Rico: BuckyDrop USA-Puerto Rico rates`);
        } else if (territory) {
            const us = getCountryMapping('US');
            targetCountry.name = us.name;
            targetCountry.code = us.code;
            targetCountry.buckyDropName = us.buckyDropName;
            targetCountry.province = US_TERRITORIES[territory];
            targetCountry.provinceCode = territory;
            logger.info(`  🏝️ US territory ${territory}: rating as US / ${US_TERRITORIES[territory]}, Island lines and couriers only`);
            addProcessingLog(`🏝️ US territory ${territory}: Island lines and couriers only`);
        }

        // Get access token for fetching product data from Shopify
        let accessToken = process.env.SHOPIFY_ACCESS_TOKEN;
        if (!accessToken) {
            const shopData = await Shop.findOne({ domain: shopDomain });
            if (shopData && shopData.accessToken) {
                accessToken = shopData.accessToken;
            }
        }

        if (!accessToken) {
            logger.error('No access token available to fetch metafields from Shopify');
            return res.status(200).json({ rates: [] });
        }

        // STEP 1: Collect all products' weights and dimensions to combine into ONE shipment
        const clothingKeywords = ['clothing', 'clothes', 'apparel', 'garment', 'wear'];
        const batteryKeywords = ['battery', 'batteries', 'battries', 'power bank', 'powerbank'];
        
        let combinedWeight = 0;
        let combinedDimensions = {
            height: 0,
            length: 0,
            width: 0
        };
        const productInfo = {
            isClothing: false,
            isBattery: false
        };
        const allMetafields = []; // Collect metafields for combined calculation

        logger.info(`📦 Combining ${processedItems.length} items into one shipment calculation`);
        
        // OPTIMIZATION: Skip Shopify API calls entirely - use weight from request and defaults
        // This saves 2-4 seconds per request
        const shopifyApiStartTime = Date.now();
        let shopifyApiTime = 0;
        
        addProcessingLog(`🔍 Starting product data lookup`, {
            itemsCount: processedItems.length,
            shopDomain: shopDomain
        });
        
        // Quick DB lookup for metafields (non-blocking, use defaults if not found)
        const productDataPromises = processedItems.map(async (item, index) => {
            const productId = item.product_id;
            const quantity = item.quantity || 1;
            const weightGrams = item.grams || 0;
            const variantWeightKg = (weightGrams / 1000) * quantity;
            // Provisional - replaced below by the metafield weight when available.
            let weightKg = variantWeightKg;
            let weightSource = 'variant';
            
            // Check for clothing/battery keywords in item name
            const name = (item.name || '').toLowerCase();
            const isClothing = clothingKeywords.some(keyword => name.includes(keyword));
            const isBattery = batteryKeywords.some(keyword => name.includes(keyword));
            
            let metafields = [];
            let dbFound = false;
            
            // PERF: in-process cache first - avoids both the DB round trip and the
            // live Shopify GraphQL fetch below on repeat quotes for the same product.
            const memoised = productId ? getCachedMetafields(productId) : null;
            if (memoised) {
                metafields = memoised;
                dbFound = true;
                logger.info(`  ⚡ Metafields from cache for ${item.name} (${memoised.length} fields)`);
            }

            // Quick DB lookup only (no Shopify API calls)
            if (productId && !memoised) {
                try {
                    const cachedProduct = await Product.findOne({
                        shopDomain: shopDomain,
                        shopifyId: productId 
                    }).select('metafields').lean();
                    
                    if (cachedProduct && cachedProduct.metafields && cachedProduct.metafields.length > 0) {
                        metafields = cachedProduct.metafields;
                        setCachedMetafields(productId, metafields);
                        dbFound = true;
                        logger.info(`  ✅ Found ${metafields.length} metafields in DB for ${item.name} (productId: ${productId})`);
                        logger.info(`     Metafield keys: ${metafields.map(m => `${m.namespace || 'default'}.${m.key}`).join(', ')}`);
                    } else {
                        logger.info(`  ⚠️ No metafields in DB for ${item.name} (productId: ${productId}) - fetching from Shopify API...`);
                        
                        // FALLBACK: Fetch metafields from Shopify API if not in database
                        // This is critical for shipping calculations - we need accurate dimensions
                        try {
                            const shopData = await Shop.findOne({ domain: shopDomain });
                            if (shopData && shopData.accessToken) {
                                const graphqlQuery = `
                                    query getProductMetafields($id: ID!) {
                                        product(id: $id) {
                                            id
                                            metafields(first: 50) {
                                                edges {
                                                    node {
                                                        id
                                                        namespace
                                                        key
                                                        value
                                                        type
                                                        description
                                                    }
                                                }
                                            }
                                        }
                                    }
                                `;
                                
                                // Convert productId to GraphQL ID format
                                const graphqlProductId = productId.startsWith('gid://') ? productId : `gid://shopify/Product/${productId}`;
                                
                                const response = await fetch(`https://${shopDomain}/admin/api/2024-01/graphql.json`, {
                                    method: 'POST',
                                    headers: {
                                        'Content-Type': 'application/json',
                                        'X-Shopify-Access-Token': shopData.accessToken
                                    },
                                    body: JSON.stringify({
                                        query: graphqlQuery,
                                        variables: { id: graphqlProductId }
                                    })
                                });
                                
                                if (response.ok) {
                                    const result = await response.json();
                                    if (result.data && result.data.product && result.data.product.metafields) {
                                        const apiMetafields = result.data.product.metafields.edges.map(edge => ({
                                            id: edge.node.id,
                                            namespace: edge.node.namespace || '',
                                            key: edge.node.key || '',
                                            value: String(edge.node.value || ''),
                                            type: edge.node.type || '',
                                            description: edge.node.description || ''
                                        }));
                                        
                                        if (apiMetafields.length > 0) {
                                            metafields = apiMetafields;
                                            setCachedMetafields(productId, metafields);
                                            logger.info(`  ✅ Fetched ${metafields.length} metafields from Shopify API for ${item.name}`);
                                            logger.info(`     Metafield keys: ${metafields.map(m => `${m.namespace || 'default'}.${m.key}`).join(', ')}`);
                                            
                                            // Optionally save to database for future use (non-blocking)
                                            if (cachedProduct) {
                                                Product.findOneAndUpdate(
                                                    { _id: cachedProduct._id },
                                                    { $set: { metafields: apiMetafields } },
                                                    { new: true }
                                                ).catch(err => logger.warn(`  ⚠️ Could not save metafields to DB: ${err.message}`));
                                            }
                                        } else {
                                            logger.warn(`  ⚠️ Shopify API returned no metafields for ${item.name}`);
                                        }
                                    }
                                } else {
                                    logger.warn(`  ⚠️ Failed to fetch metafields from Shopify API: HTTP ${response.status}`);
                                }
                            } else {
                                logger.warn(`  ⚠️ No access token available to fetch metafields from Shopify API`);
                            }
                        } catch (apiError) {
                            logger.warn(`  ⚠️ Error fetching metafields from Shopify API: ${apiError.message}`);
                        }
                        
                        if (metafields.length === 0) {
                            if (cachedProduct) {
                                logger.info(`     Product exists but metafields: ${cachedProduct.metafields ? 'empty array' : 'null/undefined'}`);
                            } else {
                                logger.info(`     Product not found in database`);
                            }
                        }
                    }
                } catch (dbError) {
                    logger.warn(`  ⚠️ DB error fetching metafields for ${item.name}: ${dbError.message}`);
                }
            } else {
                logger.info(`  ⚠️ No productId for ${item.name} - cannot lookup metafields`);
            }
            
            // Prefer the curated weight metafield over the Shopify variant weight.
            // The metafield is per piece: multiply by the pack size. The variant
            // weight fallback already holds the whole pack's weight.
            const packQty = packQtyFromItem(item);
            const metafieldWeightKg = weightKgFromMetafields(metafields);
            if (metafieldWeightKg !== null) {
                const perPack = metafieldIsWholePack(metafieldWeightKg, packQty, weightGrams);
                weightKg = metafieldWeightKg * (perPack ? 1 : packQty) * quantity;
                weightSource = packQty > 1 ? (perPack ? 'metafield (already the pack)' : `metafield x${packQty} pack`) : 'metafield';
            }

            addProcessingLog(`📦 Product ${index + 1} data`, {
                name: item.name,
                productId: productId,
                weightKg: weightKg.toFixed(3),
                weightSource: weightSource,
                variantWeightKg: variantWeightKg.toFixed(3),
                metafieldWeightKg: metafieldWeightKg === null ? null : (metafieldWeightKg * packQty * quantity).toFixed(3),
                packQty: packQty,
                isClothing: isClothing,
                isBattery: isBattery,
                metafieldsCount: metafields.length,
                dbFound: dbFound
            });

            if (weightSource.startsWith('metafield') && Math.abs(weightKg - variantWeightKg) > 0.01) {
                logger.info(`  ⚖️ ${item.name}: using metafield weight ${weightKg.toFixed(3)}kg (variant said ${variantWeightKg.toFixed(3)}kg)`);
            } else if (weightSource === 'variant') {
                logger.warn(`  ⚖️ ${item.name}: no usable weight_raw_kg_ metafield, falling back to variant weight ${variantWeightKg.toFixed(3)}kg`);
            }

            return {
                weightKg,
                weightSource,
                variantWeightKg,
                isClothing,
                isBattery,
                metafields,
                productDetails: null // Skip product details fetch entirely
            };
        });
        
        // Wait for all product data to be fetched (DB lookups only, no API calls)
        const productDataResults = await Promise.all(productDataPromises);
        shopifyApiTime = Date.now() - shopifyApiStartTime;
        logger.info(`⏱️ Product data lookup took: ${shopifyApiTime}ms (${processedItems.length} products, DB only - no Shopify API)`);
        
        addProcessingLog(`✅ Product data lookup complete`, {
            time: shopifyApiTime,
            itemsProcessed: processedItems.length,
            totalMetafields: productDataResults.reduce((sum, r) => sum + r.metafields.length, 0),
            clothingItems: productDataResults.filter(r => r.isClothing).length,
            batteryItems: productDataResults.filter(r => r.isBattery).length
        });
        
        // Process results
        for (let i = 0; i < productDataResults.length; i++) {
            const result = productDataResults[i];
            const item = processedItems[i];
            
            combinedWeight += result.weightKg;
            
            if (result.isClothing) productInfo.isClothing = true;
            if (result.isBattery) productInfo.isBattery = true;
            
            allMetafields.push(...result.metafields);
            
            // Check product details for clothing/battery keywords
            if (result.productDetails) {
                const productText = [
                    result.productDetails.title || '',
                    result.productDetails.product_type || '',
                    result.productDetails.tags || '',
                    result.productDetails.vendor || ''
                ].join(' ').toLowerCase();
                
                if (clothingKeywords.some(keyword => productText.includes(keyword))) {
                    productInfo.isClothing = true;
                }
                if (batteryKeywords.some(keyword => productText.includes(keyword))) {
                    productInfo.isBattery = true;
                }
            }
        }

        // Calculate combined dimensions for multiple items
        // For cylindrical items (like air filters), stack them vertically
        let maxHeight = 0;
        let maxDiameter = 0;
        let totalQuantity = 0;
        
        // Calculate total quantity of all items
        for (const item of processedItems) {
            totalQuantity += (item.quantity || 1);
        }
        
        addProcessingLog(`📏 Calculating dimensions`, {
            totalQuantity: totalQuantity,
            metafieldsCount: allMetafields.length
        });
        
        // Find max dimensions from all products
        for (const meta of allMetafields) {
            if (meta.key === 'height_raw' || meta.key === 'height_raw_mm_') {
                const h = parseFloat(meta.value) || 0;
                if (h > maxHeight) maxHeight = h;
            }
            if (meta.key === 'largest_diameter_raw' || meta.key === 'largest_diameter_raw_mm_') {
                const d = parseFloat(meta.value) || 0;
                if (d > maxDiameter) maxDiameter = d;
            }
        }

        // One box for the whole cart: count is always 1 on the BuckyDrop call,
        // so the box must hold every piece (cartBoxMm).
        const dimOf = (metas, keys) => {
            const m = (metas || []).find(x => keys.includes(x.key));
            return m ? (parseFloat(m.value) || 0) : 0;
        };
        const boxLines = processedItems.map((item, i) => ({
            d: dimOf(productDataResults[i] && productDataResults[i].metafields, ['largest_diameter_raw', 'largest_diameter_raw_mm_']),
            h: dimOf(productDataResults[i] && productDataResults[i].metafields, ['height_raw', 'height_raw_mm_']),
            pieces: (item.quantity || 1) * packQtyFromItem(item)
        }));
        const box = cartBoxMm(boxLines);
        combinedDimensions.height = box.height;
        combinedDimensions.length = box.length;
        combinedDimensions.width = box.width;
        addProcessingLog(`📦 Cart box`, { lines: boxLines, box });

        // Default weight if zero
        if (combinedWeight <= 0) {
            combinedWeight = 0.1 * totalQuantity; // 0.1kg per item minimum
            addProcessingLog(`⚠️ Weight was zero, using default: ${combinedWeight.toFixed(3)}kg (0.1kg × ${totalQuantity} items)`);
        }
        
        addProcessingLog(`📐 Final dimensions calculated`, {
            height: combinedDimensions.height,
            length: combinedDimensions.length,
            width: combinedDimensions.width,
            weight: combinedWeight.toFixed(3),
            maxHeight: maxHeight,
            maxDiameter: maxDiameter,
            totalQuantity: totalQuantity
        });

        // Store last request details for debugging
        // Identify source: Railway or Local
        const appUrl = process.env.SHOPIFY_APP_URL || 'http://localhost:3001';
        const isRailway = appUrl.includes('railway.app') || appUrl.includes('up.railway.app');
        const requestHost = req.get('host') || req.headers.host || 'unknown';
        const requestProtocol = req.protocol || (req.secure ? 'https' : 'http');
        const fullRequestUrl = `${requestProtocol}://${requestHost}${req.originalUrl || req.url}`;
        
        const requestDetails = {
            timestamp: new Date().toISOString(),
            shop: shopDomain,
            destination: destination.country_code || destination.country,
            weight: combinedWeight.toFixed(3),
            dimensions: {
                height: combinedDimensions.height,
                length: combinedDimensions.length,
                width: combinedDimensions.width
            },
            quantity: totalQuantity,
            itemsCount: processedItems.length,
            items: processedItems.map((item, index) => {
                const resolved = productDataResults[index];
                return {
                    name: item.name,
                    quantity: item.quantity,
                    grams: item.grams,
                    // The weight actually quoted on, and where it came from.
                    weightKg: (resolved ? resolved.weightKg : (item.grams || 0) / 1000 * (item.quantity || 1)).toFixed(3),
                    weightSource: resolved ? resolved.weightSource : 'variant',
                    variantWeightKg: resolved ? resolved.variantWeightKg.toFixed(3) : null
                };
            }),
            isClothing: productInfo.isClothing,
            isBattery: productInfo.isBattery,
            cached: false,
            // Source identification
            source: {
                serverType: isRailway ? 'RAILWAY' : 'LOCAL',
                appUrl: appUrl,
                requestHost: requestHost,
                requestUrl: fullRequestUrl,
                nodeEnv: process.env.NODE_ENV || 'development'
            }
        };
        
        console.log(`🔍 ABOUT TO SET lastRequestDetails`);
        addProcessingLog(`🔍 ABOUT TO SET lastRequestDetails`);
        lastRequestDetails = requestDetails;
        recentRequests.push(requestDetails);
        if (recentRequests.length > MAX_RECENT_REQUESTS) {
            recentRequests.shift(); // Remove oldest
        }
        console.log(`✅ SET lastRequestDetails - shop: ${requestDetails.shop}, destination: ${requestDetails.destination}`);
        addProcessingLog(`✅ SET lastRequestDetails - shop: ${requestDetails.shop}, destination: ${requestDetails.destination}`);
        
        // Log shipment details prominently to console (always visible)
        console.log(`\n📦 SHIPMENT DETAILS:`);
        console.log(`   Weight: ${combinedWeight.toFixed(3)} kg`);
        console.log(`   Dimensions: ${combinedDimensions.height}mm (H) × ${combinedDimensions.length}mm (L) × ${combinedDimensions.width}mm (W)`);
        console.log(`   Quantity: ${totalQuantity} items`);
        console.log(`   Items in Cart: ${processedItems.length}`);
        console.log(`   Clothing: ${productInfo.isClothing}, Battery: ${productInfo.isBattery}`);
        console.log(`\n`);
        
        logger.info(`═══════════════════════════════════════════════════════════`);
        logger.info(`📦 SHIPMENT DETAILS FOR LAST RATE CALL:`);
        logger.info(`   Weight: ${combinedWeight.toFixed(3)} kg`);
        logger.info(`   Dimensions: ${combinedDimensions.height}mm (H) × ${combinedDimensions.length}mm (L) × ${combinedDimensions.width}mm (W)`);
        logger.info(`   Quantity: ${totalQuantity} items`);
        logger.info(`   Total Items in Cart: ${processedItems.length}`);
        logger.info(`   Product Info: isClothing=${productInfo.isClothing}, isBattery=${productInfo.isBattery}`);
        logger.info(`═══════════════════════════════════════════════════════════`);

        // STEP 2: Check cache first
        // TEMPORARILY DISABLED FOR DEBUGGING
        const cacheCheckStartTime = Date.now();
        // DISABLED: const cacheKey = generateCacheKey(destination, processedItems, combinedWeight, combinedDimensions);
        const cachedRates = null; // DISABLED: getCachedRates(cacheKey);
        const cacheCheckTime = Date.now() - cacheCheckStartTime;
        console.log(`⚠️ CACHE TEMPORARILY DISABLED FOR DEBUGGING`);
        addProcessingLog(`⚠️ CACHE TEMPORARILY DISABLED FOR DEBUGGING`);
        console.log(`🔍 ABOUT TO CHECK CACHE (will skip because disabled)`);
        addProcessingLog(`🔍 ABOUT TO CHECK CACHE (will skip because disabled)`);
        
        if (false && cachedRates && cachedRates.length > 0) { // DISABLED
            // Only use cache if it has rates - if cache has empty array, recalculate
            // Store request details even for cache hits
            const requestDetails = {
                timestamp: new Date().toISOString(),
                shop: shopDomain,
                destination: destination.country_code || destination.country,
                weight: combinedWeight.toFixed(3),
                dimensions: {
                    height: combinedDimensions.height,
                    length: combinedDimensions.length,
                    width: combinedDimensions.width
                },
                quantity: totalQuantity,
                itemsCount: processedItems.length,
                items: processedItems.map(item => ({
                    name: item.name,
                    quantity: item.quantity,
                    grams: item.grams,
                    weightKg: ((item.grams || 0) / 1000 * (item.quantity || 1)).toFixed(3)
                })),
                isClothing: productInfo.isClothing,
                isBattery: productInfo.isBattery,
                cached: true
            };
            
            lastRequestDetails = requestDetails;
            recentRequests.push(requestDetails);
            if (recentRequests.length > MAX_RECENT_REQUESTS) {
                recentRequests.shift(); // Remove oldest
            }
            
            addProcessingLog(`⚡ Cache HIT: Returning ${cachedRates.length} cached rates`);
            logger.info(`⚡ Cache HIT! Returning cached rates - cache check: ${cacheCheckTime}ms`);
            const responseTime = Date.now() - startTime;
            const jsonResponse = { rates: cachedRates };
            const compactJson = JSON.stringify(jsonResponse);
            
            res.status(200);
            res.set({
                'Content-Type': 'application/json; charset=utf-8',
                'Content-Length': Buffer.byteLength(compactJson, 'utf8').toString(),
                'Cache-Control': 'no-cache, no-store, must-revalidate',
                'Pragma': 'no-cache',
                'Expires': '0',
                'X-Cache': 'HIT' // Header to indicate cache was used
            });
            res.send(compactJson);
            
            setImmediate(() => {
                logger.info(`✅ Cached response sent: ${cachedRates.length} rates in ${responseTime}ms`);
            });
            return;
        }
        
        if (cachedRates && cachedRates.length === 0) {
            // Cache has empty rates - clear it and recalculate
            addProcessingLog(`⚠️ Cache has empty rates - clearing cache and recalculating`);
            logger.warn(`⚠️ Cache has empty rates - clearing cache and recalculating`);
        }
        
        addProcessingLog(`💾 Cache MISS - will calculate rates`, { cacheCheckTime });

        // STEP 3: Calculate shipping ONCE for the combined cart
        // One parcel, one count, the WHOLE cart weight. This used to divide
        // combinedWeight by the quantity because ShippingService sent
        // `count: quantity`, which made BuckyDrop charge for quantity squared
        // (ten units of a 1.07 kg filter quoted CNY 5,415 instead of CNY 230).
        // `count` is now always 1, so dividing here under-quoted by the same
        // factor: a 4 item, 1.19 kg cart was priced as 0.297 kg.
        const consolidatedWeight = combinedWeight;

        const combinedProduct = {
            title: `Cart with ${processedItems.length} items`,
            variants: [{
                weight: consolidatedWeight,
                weight_unit: 'kg'
            }]
        };

        // Create combined metafields object with largest dimensions
        const combinedMetafields = [
            { namespace: 'custom', key: 'weight_raw_kg_', value: consolidatedWeight.toString() },
            { namespace: 'custom', key: 'height_raw', value: combinedDimensions.height.toString() },
            { namespace: 'custom', key: 'largest_diameter_raw', value: combinedDimensions.length.toString() }
        ];

        addProcessingLog(`⚖️ Weight sent to BuckyDrop`, {
            cartWeightKg: combinedWeight,
            totalQuantity,
            consolidatedWeightKg: consolidatedWeight
        });

        // Collect all valid routes
        const allAvailableRoutes = [];
        // Declare variables outside try block so they're accessible later
        let validIndividual = []; // For individual shipping (disabled)
        let totalIndividualPrice = 0; // For individual shipping (disabled)
        let consolidatedCheapestPrice = 999999; // For price comparison
        let routesAdded = 0; // Track routes added to response
        let routesSkipped = 0; // Track routes skipped
        // Declared here rather than in the try block below: the "no rates found"
        // diagnostics at the end of the handler reference it, and a block-scoped
        // declaration made that path throw a ReferenceError instead of logging.
        let consolidatedResult;
        
        console.log(`🔵 ABOUT TO START BUCKYDROP CALCULATION`);
        console.log(`   Target Country: ${targetCountry.name} (${targetCountry.code})`);
        console.log(`   Items: ${processedItems.length}, Weight: ${combinedWeight}kg`);
        addProcessingLog(`🔵 Starting BuckyDrop calculation for ${targetCountry.name}`);
        addProcessingLog(`   Items: ${processedItems.length}, Weight: ${combinedWeight}kg`);
        
        try {
            console.log(`🔵 INSIDE TRY BLOCK - About to call BuckyDrop API`);
            // OPTION 1: Calculate consolidated shipping (entire cart as one shipment)
            const consolidatedStartTime = Date.now();
            console.log('🔵 CALLING BUCKYDROP API - CONSOLIDATED');
            console.log(`   Product: ${combinedProduct.title}`);
            console.log(`   Weight: ${combinedProduct.variants[0]?.weight}kg`);
            console.log(`   Country: ${targetCountry.name} (${targetCountry.code})`);
            addProcessingLog(`🔵 CALLING BUCKYDROP API - CONSOLIDATED for ${targetCountry.name}`);
            logger.info(`📦 Calculating CONSOLIDATED shipping (all items together)`);
            try {
                // PERF: reuse a recent real quote for the same shipment rather than
                // paying another ~2s round trip. Filtering still runs on the result.
                const rateKey = rateCacheKey(shopDomain, targetCountry.code, combinedWeight, combinedDimensions, productInfo, targetCountry.postcode);
                const cachedRate = getCachedRates(rateKey);

                if (cachedRate) {
                    consolidatedResult = cachedRate.result;
                    logger.info(`⚡ Rate cache HIT for ${rateKey} (age ${Math.round(cachedRate.ageMs / 1000)}s, ${consolidatedResult.allRoutes.length} routes)`);
                    addProcessingLog(`⚡ Rate cache HIT`, {
                        key: rateKey,
                        ageSeconds: Math.round(cachedRate.ageMs / 1000),
                        routes: consolidatedResult.allRoutes.length
                    });
                } else {
                    const goodKey = lastGoodKey(shopDomain, targetCountry.code, combinedWeight);
                    let lastError = null;
                    for (let attempt = 1; attempt <= 2; attempt++) {
                        try {
                            consolidatedResult = await shippingService.calculateProductShipping(
                                combinedProduct,
                                combinedMetafields,
                                targetCountry,
                                totalQuantity
                            );
                            lastError = null;
                        } catch (attemptError) {
                            lastError = attemptError;
                            consolidatedResult = null;
                        }
                        if (hasRoutes(consolidatedResult)) break;
                        if (attempt === 1) {
                            logger.warn(`🔁 BuckyDrop returned no routes for ${rateKey}, retrying once`);
                            addProcessingLog(`🔁 BuckyDrop returned no routes, retrying once`, { key: rateKey, error: lastError ? lastError.message : null });
                            await new Promise(resolve => setTimeout(resolve, 400));
                        }
                    }
                    if (hasRoutes(consolidatedResult)) {
                        setCachedRates(rateKey, consolidatedResult);
                        setLastGood(goodKey, consolidatedResult);
                        addProcessingLog(`💾 Rate cache MISS - stored`, { key: rateKey });
                    } else {
                        const fallback = getLastGood(goodKey);
                        if (fallback) {
                            consolidatedResult = fallback.result;
                            logger.warn(`🛟 BuckyDrop failed twice; serving last good rates for ${goodKey} (age ${Math.round(fallback.ageMs / 1000)}s)`);
                            addProcessingLog(`🛟 Served last good rates after two failed BuckyDrop calls`, { key: goodKey, ageSeconds: Math.round(fallback.ageMs / 1000) });
                        } else if (lastError) {
                            throw lastError;
                        }
                    }
                }
                console.log(`🔵 BUCKYDROP API CALL SUCCESS`);
                console.log(`   Result type: ${typeof consolidatedResult}`);
                console.log(`   Result keys: ${consolidatedResult ? Object.keys(consolidatedResult).join(', ') : 'NULL'}`);
                console.log(`   allRoutes: ${consolidatedResult?.allRoutes ? consolidatedResult.allRoutes.length : 'NULL/UNDEFINED'}`);
                addProcessingLog(`✅ BuckyDrop API success`, {
                routesCount: consolidatedResult?.allRoutes ? consolidatedResult.allRoutes.length : 0,
                hasAllRoutes: !!consolidatedResult?.allRoutes,
                resultType: typeof consolidatedResult,
                resultKeys: consolidatedResult ? Object.keys(consolidatedResult) : null,
                time: Date.now() - consolidatedStartTime,
                cheapOption: consolidatedResult?.cheapOption ? {
                    name: consolidatedResult.cheapOption.serviceName || consolidatedResult.cheapOption.service_name,
                    price: consolidatedResult.cheapOption.totalPrice
                } : null,
                expressOption: consolidatedResult?.expressOption ? {
                    name: consolidatedResult.expressOption.serviceName || consolidatedResult.expressOption.service_name,
                    price: consolidatedResult.expressOption.totalPrice
                } : null,
                firstFewRoutes: consolidatedResult?.allRoutes ? consolidatedResult.allRoutes.slice(0, 5).map(r => ({
                    name: r.serviceName || r.service_name,
                    price: r.totalPrice,
                    available: r.available,
                    minDays: r.minTimeInTransit || r.min_time_in_transit,
                    maxDays: r.maxTimeInTransit || r.max_time_in_transit
                })) : null
            });
            } catch (buckyDropError) {
                addProcessingLog(`❌❌❌ BUCKYDROP API ERROR ❌❌❌`, {
                    error: buckyDropError.message,
                    stack: buckyDropError.stack?.substring(0, 500),
                    name: buckyDropError.name,
                    code: buckyDropError.code
                });
                logger.error('BuckyDrop API error:', buckyDropError);
                consolidatedResult = null; // Set to null so we can continue
            }
            const consolidatedTime = Date.now() - consolidatedStartTime;
            console.log(`🔵 BUCKYDROP CONSOLIDATED RESULT:`, consolidatedResult ? `${consolidatedResult.allRoutes?.length || 0} routes` : 'NULL/ERROR');
            logger.info(`⏱️ Consolidated shipping calculation took: ${consolidatedTime}ms`);

            // SPLIT PARCELS (Michael, 22 Nov 2026, Heff Zhao's 12 x P167888 cart, 21.6 kg):
            // the cheap air line (USA Air Cargo Preferential Line-B, 10-18 days) takes at
            // most 9 kg a parcel, so one heavy box only got sea freight or air at 3x the
            // price. Three 7.2 kg parcels by Line-B were cheaper than sea and a month faster.
            // When the cart is over SPLIT_TRIGGER_KG and every piece fits a parcel, pack the
            // pieces into parcels of at most SPLIT_CAP_KG, price each parcel, and for every
            // route offered on all parcels use the summed price if it beats (or replaces)
            // the one-box price. The route keeps its name; the rate says how many parcels.
            try {
                const split = await splitParcelRoutes({
                    shippingService, targetCountry, shopDomain, productInfo,
                    lines: processedItems.map((item, i) => ({
                        d: dimOf(productDataResults[i] && productDataResults[i].metafields, ['largest_diameter_raw', 'largest_diameter_raw_mm_']),
                        h: dimOf(productDataResults[i] && productDataResults[i].metafields, ['height_raw', 'height_raw_mm_']),
                        pieces: (item.quantity || 1) * packQtyFromItem(item),
                        kg: productDataResults[i] ? productDataResults[i].weightKg : 0
                    })),
                    totalKg: combinedWeight
                });
                if (split && consolidatedResult && Array.isArray(consolidatedResult.allRoutes)) {
                    const merged = mergeSplitRoutes(consolidatedResult.allRoutes, split.routes);
                    addProcessingLog(`📦📦 Split into ${split.parcels.length} parcels`, {
                        parcels: split.parcels.map(p => ({ kg: +p.kg.toFixed(2), box: p.box })),
                        added: merged.added, replaced: merged.replaced
                    });
                    logger.info(`📦📦 Split parcels: ${split.parcels.length}, routes added ${merged.added.join(', ') || 'none'}, cheaper ${merged.replaced.join(', ') || 'none'}`);
                    consolidatedResult = { ...consolidatedResult, allRoutes: merged.routes };
                }
            } catch (splitError) {
                logger.warn(`Split parcel pricing failed, keeping the one-box rates: ${splitError.message}`);
                addProcessingLog(`⚠️ Split parcel pricing failed`, { error: splitError.message });
            }
            
            // OPTION 2: Calculate individual shipping for each product (with rate limiting protection)
            //
            // PERF: for a single-item cart "individual" is the same shipment as
            // "consolidated" - same weight, same dimensions, same destination - so
            // it costs a second BuckyDrop round trip (~800ms) to reproduce an answer
            // we already have. Measured on a real quote: consolidated 37.72 CNY,
            // individual 37.72 CNY, savings 0.00. Skip it when there is one item.
            const individualStartTime = Date.now();
            const skipIndividual = processedItems.length < 2;
            // Declared out here because the timing breakdown below reads it on
            // both paths; block-scoping it inside the else threw a ReferenceError.
            let individualTime = 0;

            if (skipIndividual) {
                logger.info(`⏭️ Skipping INDIVIDUAL shipping: single-item cart, identical to consolidated`);
                addProcessingLog(`⏭️ Skipped individual shipping (single-item cart)`, {
                    itemCount: processedItems.length,
                    savedRoundTrip: true
                });
            } else {
            logger.info(`📦 Calculating INDIVIDUAL shipping (each product separately)`);
            addProcessingLog(`📦 Starting individual shipping calculation for ${processedItems.length} products`);

            // Add delay between requests to avoid rate limiting (BuckyDrop has rate limits)
            const individualCalculations = await Promise.all(
                processedItems.map(async (item, index) => {
                    // Add small delay between requests to avoid rate limiting (100ms per item)
                    if (index > 0) {
                        await new Promise(resolve => setTimeout(resolve, 100 * index));
                    }
                    // Use the weight already resolved for this item (metafield first,
                    // variant as fallback) rather than re-deriving it from item.grams,
                    // which carries the unreliable Shopify variant weight.
                    const itemWeightKg = productDataResults[index]
                        ? productDataResults[index].weightKg
                        : ((item.grams || 0) / 1000) * (item.quantity || 1);
                    const itemProduct = {
                        title: item.name || `Product ${index + 1}`,
                        variants: [{
                            weight: itemWeightKg,
                            weight_unit: 'kg'
                        }]
                    };
                    
                    // Get metafields for this specific product
                    const itemMetafields = productDataResults[index]?.metafields || [];
                    
                    // DEBUG: Log metafields lookup
                    logger.info(`  🔍 Metafields for ${item.name}:`, {
                        metafieldsCount: itemMetafields.length,
                        metafieldKeys: itemMetafields.map(m => m.key),
                        productId: item.product_id
                    });
                    addProcessingLog(`🔍 Metafields lookup for ${item.name}`, {
                        metafieldsCount: itemMetafields.length,
                        metafieldKeys: itemMetafields.map(m => m.key),
                        allMetafields: itemMetafields.map(m => ({ key: m.key, value: m.value, namespace: m.namespace })),
                        productId: item.product_id
                    });
                    
                    // Look for height - try multiple possible keys and namespaces
                    // Metafields can be: custom.height_raw, shipping.height_raw, or just height_raw
                    const heightMetafield = itemMetafields.find(m => {
                        const key = (m.key || '').toLowerCase();
                        const namespace = (m.namespace || '').toLowerCase();
                        return key === 'height_raw' || 
                               key === 'height_raw_mm_' ||
                               key === 'height' ||
                               (namespace === 'custom' && key.includes('height')) ||
                               (namespace === 'shipping' && key.includes('height'));
                    });
                    const itemHeight = heightMetafield ? parseFloat(heightMetafield.value) || combinedDimensions.height : combinedDimensions.height;
                    
                    // Look for diameter - try multiple possible keys and namespaces
                    const diameterMetafield = itemMetafields.find(m => {
                        const key = (m.key || '').toLowerCase();
                        const namespace = (m.namespace || '').toLowerCase();
                        return key === 'largest_diameter_raw' || 
                               key === 'largest_diameter_raw_mm_' ||
                               key === 'diameter' ||
                               key === 'largest_diameter' ||
                               (namespace === 'custom' && (key.includes('diameter') || key.includes('width'))) ||
                               (namespace === 'shipping' && (key.includes('diameter') || key.includes('width')));
                    });
                    const itemDiameter = diameterMetafield ? parseFloat(diameterMetafield.value) || combinedDimensions.length : combinedDimensions.length;
                    
                    logger.info(`  📐 Dimensions for ${item.name}: height=${itemHeight}mm, diameter=${itemDiameter}mm (from metafield: ${!!heightMetafield}/${!!diameterMetafield})`);
                    addProcessingLog(`📐 Dimensions for ${item.name}`, {
                        height: itemHeight,
                        diameter: itemDiameter,
                        heightFromMetafield: !!heightMetafield,
                        diameterFromMetafield: !!diameterMetafield,
                        usingDefaults: !heightMetafield || !diameterMetafield
                    });
                    
                    const itemMetafieldsFormatted = [
                        { namespace: 'custom', key: 'weight_raw_kg_', value: itemWeightKg.toString() },
                        { namespace: 'custom', key: 'height_raw', value: itemHeight.toString() },
                        { namespace: 'custom', key: 'largest_diameter_raw', value: itemDiameter.toString() }
                    ];
                    
                    try {
                        // Use the weight already resolved for this item (metafield first,
                    // variant as fallback) rather than re-deriving it from item.grams,
                    // which carries the unreliable Shopify variant weight.
                    const itemWeightKg = productDataResults[index]
                        ? productDataResults[index].weightKg
                        : ((item.grams || 0) / 1000) * (item.quantity || 1);
                        logger.info(`  🔍 Calling BuckyDrop for ${item.name}: weight=${itemWeightKg.toFixed(3)}kg, quantity=${item.quantity || 1}, country=${targetCountry.code}`);
                        addProcessingLog(`🔍 Calling BuckyDrop for ${item.name}`, {
                            weight: itemWeightKg,
                            quantity: item.quantity || 1,
                            country: targetCountry.code,
                            grams: item.grams
                        });
                        
                        const itemResult = await shippingService.calculateProductShipping(
                            itemProduct,
                            itemMetafieldsFormatted,
                            targetCountry,
                            item.quantity || 1
                        );
                        
                        // DEBUG: Log the full result to understand why routes might be missing
                        logger.info(`  📦 BuckyDrop result for ${item.name}:`, {
                            hasResult: !!itemResult,
                            hasAllRoutes: !!(itemResult?.allRoutes),
                            allRoutesCount: itemResult?.allRoutes?.length || 0,
                            resultType: typeof itemResult,
                            resultKeys: itemResult ? Object.keys(itemResult) : null,
                            hasError: !!(itemResult?.error),
                            errorMessage: itemResult?.error?.message || null
                        });
                        addProcessingLog(`📦 BuckyDrop result for ${item.name}`, {
                            hasResult: !!itemResult,
                            hasAllRoutes: !!(itemResult?.allRoutes),
                            allRoutesCount: itemResult?.allRoutes?.length || 0,
                            resultType: typeof itemResult,
                            resultKeys: itemResult ? Object.keys(itemResult) : null,
                            hasError: !!(itemResult?.error),
                            errorMessage: itemResult?.error?.message || null,
                            firstFewRoutes: itemResult?.allRoutes?.slice(0, 3).map(r => ({
                                name: r.serviceName || r.service_name,
                                price: r.totalPrice,
                                available: r.available
                            })) || null
                        });
                        
                        // Get the actual cheapest route price in CNY (not USD fallback values)
                        let cheapestPriceCNY = 999999;
                        if (itemResult && itemResult.allRoutes && itemResult.allRoutes.length > 0) {
                            const availableRoutes = itemResult.allRoutes.filter(r => 
                                r.available !== false && 
                                r.totalPrice && 
                                r.totalPrice > 0 && 
                                r.totalPrice < 100000 // Sanity check: price should be reasonable
                            );
                            
                            logger.info(`  📊 Filtered routes for ${item.name}: ${availableRoutes.length} available out of ${itemResult.allRoutes.length} total`);
                            
                            if (availableRoutes.length > 0) {
                                const cheapestRoute = availableRoutes
                                    .sort((a, b) => (a.totalPrice || 999999) - (b.totalPrice || 999999))[0];
                                if (cheapestRoute && cheapestRoute.totalPrice) {
                                    cheapestPriceCNY = cheapestRoute.totalPrice;
                                    logger.info(`  ✅ Individual shipping for ${item.name}: Found cheapest route at ${cheapestPriceCNY.toFixed(2)} CNY`);
                                    addProcessingLog(`✅ Individual shipping for ${item.name}: ${cheapestPriceCNY.toFixed(2)} CNY`);
                                } else {
                                    logger.warn(`  ⚠️ Individual shipping for ${item.name}: Cheapest route has no valid price`);
                                    addProcessingLog(`⚠️ Individual shipping for ${item.name}: No valid price found`);
                                }
                            } else {
                                logger.warn(`  ⚠️ Individual shipping for ${item.name}: No available routes with valid prices (${itemResult.allRoutes.length} total routes, all filtered out)`);
                                addProcessingLog(`⚠️ Individual shipping for ${item.name}: No valid routes`, {
                                    totalRoutes: itemResult.allRoutes.length,
                                    availableRoutes: itemResult.allRoutes.filter(r => r.available !== false).length,
                                    routesWithPrice: itemResult.allRoutes.filter(r => r.totalPrice && r.totalPrice > 0).length,
                                    sampleRoutes: itemResult.allRoutes.slice(0, 3).map(r => ({
                                        name: r.serviceName || r.service_name,
                                        available: r.available,
                                        price: r.totalPrice
                                    }))
                                });
                            }
                        } else {
                            const reason = !itemResult ? 'itemResult is null/undefined' : 
                                          !itemResult.allRoutes ? 'allRoutes is null/undefined' : 
                                          itemResult.allRoutes.length === 0 ? 'allRoutes is empty array' : 'unknown';
                            logger.warn(`  ⚠️ Individual shipping for ${item.name}: No routes in result - ${reason}`);
                            
                            // FALLBACK: Use consolidated shipping price proportionally by weight
                            if (consolidatedResult && consolidatedResult.allRoutes && consolidatedResult.allRoutes.length > 0) {
                                const cheapestConsolidatedRoute = consolidatedResult.allRoutes
                                    .filter(r => r.available !== false && r.totalPrice && r.totalPrice > 0)
                                    .sort((a, b) => (a.totalPrice || 999999) - (b.totalPrice || 999999))[0];
                                
                                if (cheapestConsolidatedRoute && cheapestConsolidatedRoute.totalPrice) {
                                    // Calculate proportional price based on weight
                                    const itemWeightRatio = itemWeightKg / combinedWeight;
                                    const fallbackPrice = cheapestConsolidatedRoute.totalPrice * itemWeightRatio;
                                    cheapestPriceCNY = Math.ceil(fallbackPrice * 100) / 100; // Round to 2 decimals
                                    
                                    logger.info(`  🔄 FALLBACK: Using consolidated price for ${item.name}: ${cheapestPriceCNY.toFixed(2)} CNY (${(itemWeightRatio * 100).toFixed(1)}% of ${cheapestConsolidatedRoute.totalPrice.toFixed(2)} CNY by weight)`);
                                    addProcessingLog(`🔄 FALLBACK: Using consolidated price for ${item.name}`, {
                                        fallbackPrice: cheapestPriceCNY,
                                        consolidatedPrice: cheapestConsolidatedRoute.totalPrice,
                                        itemWeight: itemWeightKg,
                                        totalWeight: combinedWeight,
                                        weightRatio: itemWeightRatio,
                                        routeName: cheapestConsolidatedRoute.serviceName || cheapestConsolidatedRoute.service_name
                                    });
                                } else {
                                    logger.warn(`  ⚠️ FALLBACK: Consolidated route has no valid price`);
                                }
                            } else {
                                logger.warn(`  ⚠️ FALLBACK: No consolidated routes available for fallback`);
                            }
                            
                            // Log BuckyDrop debug info to understand why no routes
                            if (itemResult?.debugLogs && itemResult.debugLogs.length > 0) {
                                logger.warn(`  📋 BuckyDrop debug logs for ${item.name}:`, itemResult.debugLogs);
                            }
                            if (itemResult?.adjWeight || itemResult?.adjDimensions) {
                                logger.warn(`  📋 BuckyDrop calculated params for ${item.name}:`, {
                                    adjWeight: itemResult.adjWeight,
                                    adjDimensions: itemResult.adjDimensions,
                                    rawWeight: itemResult.rawWeight
                                });
                            }
                            
                            addProcessingLog(`⚠️ Individual shipping for ${item.name}: No routes found`, {
                                reason: reason,
                                hasResult: !!itemResult,
                                hasAllRoutes: !!(itemResult?.allRoutes),
                                allRoutesLength: itemResult?.allRoutes?.length || 0,
                                error: itemResult?.error || null,
                                debugLogs: itemResult?.debugLogs || [],
                                adjWeight: itemResult?.adjWeight,
                                adjDimensions: itemResult?.adjDimensions,
                                rawWeight: itemResult?.rawWeight,
                                requestParams: {
                                    weight: itemWeightKg,
                                    height: itemHeight,
                                    diameter: itemDiameter,
                                    quantity: item.quantity || 1,
                                    country: targetCountry.code
                                },
                                fallbackApplied: cheapestPriceCNY < 999999,
                                fallbackPrice: cheapestPriceCNY < 999999 ? cheapestPriceCNY : null
                            });
                        }
                        
                        return {
                            item: item,
                            result: itemResult,
                            cheapestPrice: cheapestPriceCNY
                        };
                    } catch (error) {
                        logger.warn(`  ⚠️ Failed to calculate individual shipping for ${item.name}: ${error.message}`);
                        return null;
                    }
                })
            );
            individualTime = Date.now() - individualStartTime;
            logger.info(`⏱️ Individual shipping calculations took: ${individualTime}ms (${processedItems.length} products)`);
            addProcessingLog(`✅ Individual shipping calculation complete`, { time: individualTime, itemsCount: processedItems.length });
            
            // Calculate total for individual shipping
            // Include items with valid prices (from routes OR fallback)
            validIndividual = individualCalculations.filter(c => 
                c !== null && 
                c.cheapestPrice > 0 && // Must have a price > 0
                c.cheapestPrice < 100000 // Only include items with valid prices (not the 999999 fallback)
                // Note: We include items with fallback prices too (they have valid prices but allRoutes.length === 0)
            );
            totalIndividualPrice = validIndividual.reduce((sum, calc) => sum + calc.cheapestPrice, 0);
            
            logger.info(`📊 Individual Shipping Summary:`);
            logger.info(`   Valid calculations: ${validIndividual.length} / ${individualCalculations.length}`);
            logger.info(`   Total price: ${totalIndividualPrice.toFixed(2)} CNY`);
            addProcessingLog(`📊 Individual Shipping: ${validIndividual.length} valid, Total: ${totalIndividualPrice.toFixed(2)} CNY`);
            
            // Allow individual shipping even if not all items have routes (use the ones that do)
            if (validIndividual.length === 0) {
                logger.warn(`⚠️ Individual shipping: No items have valid routes. Hiding individual shipping option.`);
                addProcessingLog(`⚠️ Individual shipping: No items have valid routes - hiding option`);
                totalIndividualPrice = 0;
            } else if (validIndividual.length < processedItems.length) {
                logger.info(`ℹ️ Individual shipping: Using ${validIndividual.length} of ${processedItems.length} items (some failed to get rates)`);
                addProcessingLog(`ℹ️ Individual shipping: Using ${validIndividual.length}/${processedItems.length} items`);
                // DON'T reset totalIndividualPrice - keep it so we can show the option
            }
            
            addProcessingLog(`📊 Individual shipping final check`, {
                validIndividualCount: validIndividual.length,
                processedItemsCount: processedItems.length,
                totalIndividualPrice: totalIndividualPrice,
                willShow: validIndividual.length > 0 && totalIndividualPrice > 0 && totalIndividualPrice < 100000,
                validIndividualItems: validIndividual.map(c => ({
                    name: c.item.name,
                    cheapestPrice: c.cheapestPrice
                }))
            });
            
            // CRITICAL: Ensure totalIndividualPrice is NOT reset if we have valid items
            // This prevents the old code logic from hiding individual shipping incorrectly
            if (validIndividual.length > 0 && totalIndividualPrice === 0) {
                logger.warn(`⚠️ WARNING: totalIndividualPrice was reset to 0 but we have ${validIndividual.length} valid items! Recalculating...`);
                totalIndividualPrice = validIndividual.reduce((sum, calc) => sum + calc.cheapestPrice, 0);
                addProcessingLog(`🔧 FIXED: Recalculated totalIndividualPrice to ${totalIndividualPrice.toFixed(2)} CNY`);
            }
            
            } // end of individual shipping calculation (skipped for single-item carts)

            // Calculate consolidated cheapest price from actual routes (in CNY)
            consolidatedCheapestPrice = 999999;
            if (consolidatedResult && consolidatedResult.allRoutes && consolidatedResult.allRoutes.length > 0) {
                const cheapestConsolidatedRoute = consolidatedResult.allRoutes
                    .filter(r => r.available !== false && r.totalPrice)
                    .sort((a, b) => (a.totalPrice || 999999) - (b.totalPrice || 999999))[0];
                if (cheapestConsolidatedRoute && cheapestConsolidatedRoute.totalPrice) {
                    consolidatedCheapestPrice = cheapestConsolidatedRoute.totalPrice;
                }
            }
            
            logger.info(`💰 Price Comparison:`);
            logger.info(`   Consolidated: ${consolidatedCheapestPrice.toFixed(2)} CNY`);
            logger.info(`   Individual (sum): ${totalIndividualPrice.toFixed(2)} CNY`);
            logger.info(`   Savings: ${totalIndividualPrice > consolidatedCheapestPrice ? 'Consolidated is cheaper' : 'Individual is cheaper'} by ${Math.abs(totalIndividualPrice - consolidatedCheapestPrice).toFixed(2)} CNY`);
            
            // Collect individual shipping routes (best option per product)
            const individualRoutes = [];
            for (const calc of validIndividual) {
                if (calc.result && calc.result.allRoutes && calc.result.allRoutes.length > 0) {
                    // Find cheapest route for this product
                    const cheapestRoute = calc.result.allRoutes
                        .filter(r => r.available !== false && r.totalPrice)
                        .sort((a, b) => (a.totalPrice || 999999) - (b.totalPrice || 999999))[0];
                    
                    if (cheapestRoute) {
                        individualRoutes.push({
                            ...cheapestRoute,
                            productName: calc.item.name,
                            productQuantity: calc.item.quantity
                        });
                    }
                }
            }
            
            // Use consolidated result for processing, but we'll add individual option too
            const result = consolidatedResult;
            const buckyDropTime = consolidatedTime + individualTime;
            
            logger.info(`📦 Individual shipping: Found ${individualRoutes.length} product routes (out of ${processedItems.length} products)`);
            
            // Log timing breakdown
            const timeBeforeProcessing = Date.now() - startTime;
            logger.info(`⏱️ Timing breakdown: Shopify APIs=${shopifyApiTime}ms, BuckyDrop=${buckyDropTime}ms (Consolidated=${consolidatedTime}ms, Individual=${individualTime}ms), Before processing=${timeBeforeProcessing}ms`);

            // Collect all valid routes
            // Settings are needed before the route loop for the volumetric guard.
            // getShippingOptionSettings is cached, so the later read for the
            // disabled/forced lists costs nothing extra.
            const guardSettings = await getShippingOptionSettings(shopDomain);
            const volumetricGuardEnabled = guardSettings.volumetricGuard === true;
            const volumetricGuardRatio = Number(guardSettings.volumetricGuardRatio) > 0
                ? Number(guardSettings.volumetricGuardRatio)
                : 0.95;
            const volumetricGuardSkipped = [];

            let routesToProcess = [];
            console.log('🔵 BUCKYDROP RESULT CHECK:');
            console.log(`   consolidatedResult: ${consolidatedResult ? 'EXISTS' : 'NULL'}`);
            console.log(`   result: ${result ? 'EXISTS' : 'NULL'}`);
            console.log(`   result.allRoutes: ${result?.allRoutes ? result.allRoutes.length : 'NULL/UNDEFINED'}`);
            console.log(`   result.cheapOption: ${result?.cheapOption ? 'EXISTS' : 'NULL'}`);
            console.log(`   result.expressOption: ${result?.expressOption ? 'EXISTS' : 'NULL'}`);
            if (result && result.allRoutes && Array.isArray(result.allRoutes) && result.allRoutes.length > 0) {
                routesToProcess = result.allRoutes;
                console.log(`   ✅ Using ${result.allRoutes.length} routes from allRoutes`);
                logger.info(`  ✓ Found ${result.allRoutes.length} routes for combined shipment`);
            } else {
                console.log(`   ⚠️ allRoutes empty/null, checking cheapOption/expressOption`);
                logger.warn(`  ⚠️ allRoutes not available, using cheapOption and expressOption`);
                if (result && result.cheapOption) {
                    routesToProcess.push(result.cheapOption);
                    console.log(`   ✅ Added cheapOption`);
                }
                if (result && result.expressOption) {
                    routesToProcess.push(result.expressOption);
                    console.log(`   ✅ Added expressOption`);
                }
            }
            
            // If no routes at all, log error
            if (routesToProcess.length === 0) {
                addProcessingLog(`❌❌❌ NO ROUTES TO PROCESS`, {
                    consolidatedResult: consolidatedResult ? 'EXISTS' : 'NULL',
                    consolidatedResultType: typeof consolidatedResult,
                    resultAllRoutes: result?.allRoutes ? result.allRoutes.length : 'NULL',
                    resultCheapOption: result?.cheapOption ? 'EXISTS' : 'NULL',
                    resultExpressOption: result?.expressOption ? 'EXISTS' : 'NULL',
                    consolidatedAllRoutes: consolidatedResult?.allRoutes ? consolidatedResult.allRoutes.length : 'NULL'
                });
                logger.error(`❌ No routes to process - consolidatedResult may be null or empty`);
            }
            
            console.log(`🔵 TOTAL ROUTES TO PROCESS: ${routesToProcess.length}`);
            // Reduced logging - only log count in production
            if (process.env.NODE_ENV !== 'production') {
                logger.info(`  Processing ${routesToProcess.length} routes from BuckyDrop`);
            }
            addProcessingLog(`🔵 Processing ${routesToProcess.length} routes from BuckyDrop`, {
                routesToProcessCount: routesToProcess.length,
                consolidatedResultExists: !!consolidatedResult,
                consolidatedAllRoutesCount: consolidatedResult?.allRoutes ? consolidatedResult.allRoutes.length : 0,
                routesPreview: routesToProcess.slice(0, 10).map((r, idx) => ({
                    index: idx,
                    name: r.serviceName || r.service_name || 'UNKNOWN',
                    price: r.totalPrice || 0,
                    available: r.available,
                    minDays: r.minTimeInTransit || r.min_time_in_transit || 5,
                    maxDays: r.maxTimeInTransit || r.max_time_in_transit || 15
                }))
            });
            // Reset counters for this batch
            routesAdded = 0;
            routesSkipped = 0;
            for (const route of routesToProcess) {
                addProcessingLog(`🔍 Processing route`, {
                    routeName: route.serviceName || route.service_name || 'UNKNOWN',
                    available: route.available,
                    totalPrice: route.totalPrice,
                    index: routesAdded + routesSkipped
                });
                let routeName = route.serviceName || route.service_name || route.channelName || route.channel_name || 'BuckyDrop Shipping';
                
                // Only include routes that are available
                if (route.available === false || !route.totalPrice) {
                    console.log(`   ⏭️ Skipped: ${routeName} (available=${route.available}, price=${route.totalPrice})`);
                    addProcessingLog(`⏭️ Skipped route: ${routeName} (available=${route.available}, price=${route.totalPrice})`);
                    routesSkipped++;
                    continue;
                }

                // Volumetric guard: some services charge on volumetric weight only
                // (calculateWeightType = 1) and ignore what the parcel actually
                // weighs. On a dense item that quotes far below what the
                // weight-based carriers charge, and we absorb the difference.
                // BuckyDrop reports both numbers, so compare them directly.
                if (volumetricGuardEnabled) {
                    const chargedW = Number(route.calculateWeight);
                    const actualW = Number(route.parcelTotalWeight);
                    if (Number.isFinite(chargedW) && Number.isFinite(actualW) && actualW > 0 &&
                        chargedW < actualW * volumetricGuardRatio) {
                        const reason = `charges on ${chargedW}kg but the parcel weighs ${actualW}kg`;
                        console.log(`   ⚠️ Volumetric guard skipped: ${routeName} (${reason})`);
                        logger.warn(`  ⚠️ Volumetric guard skipped ${routeName}: ${reason}`);
                        addProcessingLog(`⚠️ Volumetric guard skipped route`, {
                            routeName,
                            chargedWeightKg: chargedW,
                            actualWeightKg: actualW,
                            price: route.totalPrice
                        });
                        volumetricGuardSkipped.push({ name: routeName, chargedW, actualW, price: route.totalPrice });
                        routesSkipped++;
                        continue;
                    }
                }
                routesAdded++;
                console.log(`   ✅ Processing: ${routeName} (price=${route.totalPrice})`);
                addProcessingLog(`✅ Adding route: ${routeName} (${route.totalPrice} CNY)`);
                
                // BuckyDrop provides prices in RMB (CNY)
                // Send CNY currency to Shopify - Shopify will convert to checkout currency automatically
                // This supports all 100+ currencies Shopify supports
                const routePriceRMB = parseFloat(route.totalPrice || route.total_price || 0);
                const routePriceFinal = routePriceRMB; // Keep as RMB - Shopify handles conversion
                
                // Reduced logging for performance
                    
                    // Get delivery days from transit time
                    let minDays = route.minTimeInTransit || route.min_time_in_transit || 5;
                    let maxDays = route.maxTimeInTransit || route.max_time_in_transit || 15;
                    
                    // Add buffer ONLY for Small Package routes (check original name before cleaning)
                    // BuckyDrop returns business days, but we need to add buffer for:
                    // 1. Processing/handling time (1-2 days)
                    // 2. Weekend conversion (business days → calendar days)
                    // 3. Customs clearance delays
                    if (routeName.toLowerCase().includes('small package')) {
                        const baseMinDays = minDays;
                        const baseMaxDays = maxDays;
                        // Add buffer: +2 days for processing/handling, +30% for weekend conversion
                        minDays = Math.ceil(baseMinDays * 1.3) + 2;
                        maxDays = Math.ceil(baseMaxDays * 1.3) + 2;
                        logger.info(`    ⏱️ Added buffer to Small Package: ${baseMinDays}-${baseMaxDays} days → ${minDays}-${maxDays} days`);
                    }
                    
                    // FILTERING RULES:
                    // Hide rates with "clothing/clothes" unless product IS clothing
                    const routeNameLower = routeName.toLowerCase();
                    if ((routeNameLower.includes('clothing') || routeNameLower.includes('clothes')) && !productInfo.isClothing) {
                        logger.info(`    ⏭️ Skipped route (contains 'clothing/clothes' but product is not clothing): ${routeName}`);
                        continue;
                    }
                    
                    // Hide rates with "batteries/battries" unless product IS a battery
                    // 28 Oct 2026: "Battery" singular slipped through ("Europe DHL Duty-Prepaid Line (Pure Battery )" in Finland)
                    if (/batter(y|ies)|battries/.test(routeNameLower) && !productInfo.isBattery) {
                        logger.info(`    ⏭️ Skipped route (contains 'batteries/battries' but product is not a battery): ${routeName}`);
                        continue;
                    }
                    
                    // Hide special-goods lines (cosmetics, liquids, magnets): our parts ship as general cargo.
                    // Michael, 28 Oct 2026: Finland checkout showed "Europe DHL Duty-Prepaid Line (Special )".
                    if (/\(\s*special\s*\)|special\s+cargo|cosmetic/.test(routeNameLower)) {
                        continue;
                    }

                    // Rename NL Post routes to cleaner names (do this FIRST, before other replacements)
                    // Match with flexible spacing to handle any variations
                    const originalName = routeName;
                    routeName = routeName.replace(/NL\s+Post\s+Preferential\s+Standard\s+Air\s+Mail/gi, 'Standard Air Mail');
                    routeName = routeName.replace(/NL\s+Post\s+Preferential\s+Air\s+Mail/gi, 'Standard Air Mail');
                    // Also match without "Preferential" in case it's already been removed
                    routeName = routeName.replace(/NL\s+Post\s+Standard\s+Air\s+Mail/gi, 'Standard Air Mail');
                    if (originalName !== routeName) {
                        logger.info(`    🔄 Renamed route: "${originalName}" → "${routeName}"`);
                    }
                    
                    // AGGRESSIVE: Remove "Hong Kong" / "Hongkong" / "HK" from UPS routes (do this EARLY)
                    // This must happen before other cleaning to catch all variations
                    // Check if it's a UPS route and contains Hong Kong variations
                    const isUPS = routeName.toUpperCase().includes('UPS');
                    const hasHongKong = /Hong\s*Kong|Hongkong|Hong-Kong|\bHK\b/i.test(routeName);
                    if (isUPS && hasHongKong) {
                        const beforeClean = routeName;
                        routeName = routeName.replace(/Hong\s*Kong/gi, '');
                        routeName = routeName.replace(/Hongkong/gi, '');
                        routeName = routeName.replace(/Hong-Kong/gi, '');
                        routeName = routeName.replace(/\bHK\b/gi, '');
                        routeName = routeName.replace(/HK\s+/gi, '');
                        routeName = routeName.replace(/\s+HK/gi, '');
                        routeName = routeName.replace(/\(HK\)/gi, '');
                        routeName = routeName.replace(/HK-/gi, '');
                        routeName = routeName.replace(/-HK/gi, '');
                        // Remove empty parentheses like "UPS()" → "UPS" (do this early)
                        routeName = routeName.replace(/\(\)/g, '');
                        // Also remove patterns like "UPS()-5000" → "UPS-5000" (remove empty parens before dashes)
                        routeName = routeName.replace(/\(\)-/g, '-');
                        // Remove any remaining empty parentheses (multiple passes to catch all)
                        routeName = routeName.replace(/\(\)/g, '');
                        routeName = routeName.replace(/\s+/g, ' ').trim();
                        logger.info(`    🔄 Cleaned UPS route: "${beforeClean}" → "${routeName}"`);
                        addProcessingLog(`🔄 Cleaned UPS route: "${beforeClean}" → "${routeName}"`);
                    }
                    
                    // Remove "Yun" from "YunExpress"
                    routeName = routeName.replace(/YunExpress/gi, 'Express');
                    routeName = routeName.replace(/Yun Express/gi, 'Express');
                    // Remove "(General)" from the end
                    routeName = routeName.replace(/\s*\(General\)\s*$/gi, '');
                    
                    // Rename all EUB and ETK variants to "ePacket"
                    routeName = routeName.replace(/^EUB-HB$/gi, 'ePacket');
                    routeName = routeName.replace(/^EUB-HZ$/gi, 'ePacket');
                    routeName = routeName.replace(/^EUB$/gi, 'ePacket');
                    routeName = routeName.replace(/^EUB-/gi, 'ePacket');
                    routeName = routeName.replace(/^ETK-HB$/gi, 'ePacket');
                    routeName = routeName.replace(/^ETK$/gi, 'ePacket');
                    routeName = routeName.replace(/^ETK-/gi, 'ePacket');
                    
                    // Clean up service names - remove unwanted prefixes and suffixes
                    // Remove "HK" prefix (e.g., "HK DHL Preferential Line" → "DHL Preferential Line")
                    routeName = routeName.replace(/^HK\s+/gi, '');
                    // Remove "(HK)" anywhere in the name (e.g., "UPS(HK)-5000" → "UPS-5000")
                    routeName = routeName.replace(/\(HK\)/gi, '');
                    // Remove "Preferential Line" suffix (e.g., "DHL Preferential Line" → "DHL")
                    routeName = routeName.replace(/\s*Preferential\s+Line\s*$/gi, '');
                    // Remove "-5000", "-5500" etc. suffixes (e.g., "UPS-5000" → "UPS")
                    routeName = routeName.replace(/-\d+$/gi, '');
                    // Remove "Preferential" alone if it remains
                    routeName = routeName.replace(/\s*Preferential\s*$/gi, '');
                    // Remove "(General Cargo)", "(General)", "(Special Cargo)", etc. from anywhere
                    routeName = routeName.replace(/\s*\(General\s+Cargo\)\s*/gi, ' ');
                    routeName = routeName.replace(/\s*\(General\)\s*/gi, ' ');
                    routeName = routeName.replace(/\s*\(Special\s+Cargo\)\s*/gi, ' ');
                    routeName = routeName.replace(/\s*\(Special\)\s*/gi, ' ');
                    // Remove "UK Duty-Free" prefix (e.g., "UK Duty-Free Air Express" → "Air Express")
                    routeName = routeName.replace(/^UK\s+Duty-Free\s+/gi, '');
                    // Remove "US Duty-Free" prefix (e.g., "US Duty-Free Air Express" → "Air Express")
                    routeName = routeName.replace(/^US\s+Duty-Free\s+/gi, '');
                    // Remove "Duty-Free" prefix
                    routeName = routeName.replace(/^Duty-Free\s+/gi, '');
                    // Remove "Duty-Free" anywhere in the name (e.g., "US Duty-Free Air Express" → "US Air Express")
                    routeName = routeName.replace(/\s+Duty-Free\s+/gi, ' ');
                    // Remove "US Ocean Carriage" → "Ocean Shipping"
                    routeName = routeName.replace(/^US\s+Ocean\s+Carriage$/gi, 'Ocean Shipping');
                    routeName = routeName.replace(/^US\s+Ocean\s+Carriage\s+/gi, 'Ocean Shipping ');
                    // Remove "(Regular Ship)" suffix
                    routeName = routeName.replace(/\s*\(Regular\s+Ship\)\s*$/gi, '');
                    // Remove "Regular Ship" suffix
                    routeName = routeName.replace(/\s+Regular\s+Ship\s*$/gi, '');
                    // Europe's duty-prepaid DHL lines: say what the customer gets (no import duty to pay on arrival)
                    routeName = routeName.replace(/^Europe\s+DHL\s+Duty-Prepaid\s+Express\s+Line$/i, 'DHL Express, duties paid');
                    routeName = routeName.replace(/^Europe\s+DHL\s+Duty-Prepaid\s+Line$/i, 'DHL, duties paid');
                    routeName = routeName.replace(/^DHL\s+Preferential\s+Line\s+\(Heavy\s+Cargo\)$/i, 'DHL Heavy Cargo');
                    routeName = routeName.replace(/^EU\s*&\s*US\s+Air\s+Freight\s+Dedicated\s+Line$/i, 'Air Freight Dedicated Line');
                    // Stray spaces inside brackets from BuckyDrop ("(Special )" -> "(Special)")
                    routeName = routeName.replace(/\(\s+/g, '(').replace(/\s+\)/g, ')');
                    // Fix redundant "Express" (e.g., "Express Fast Express Line" → "Express Fast Line")
                    routeName = routeName.replace(/Express\s+Fast\s+Express/gi, 'Express Fast');
                    routeName = routeName.replace(/Express\s+Express/gi, 'Express');
                    // FINAL: Remove "Hong Kong" / "HK" from any remaining UPS routes (final cleanup)
                    // This is a catch-all to ensure no "Hong Kong" remains in UPS routes
                    if (routeName.toUpperCase().includes('UPS')) {
                        const beforeFinal = routeName;
                        routeName = routeName.replace(/Hong\s*Kong/gi, '');
                        routeName = routeName.replace(/Hongkong/gi, '');
                        routeName = routeName.replace(/Hong-Kong/gi, '');
                        routeName = routeName.replace(/\bHK\b/gi, '');
                        routeName = routeName.replace(/HK\s+/gi, '');
                        routeName = routeName.replace(/\s+HK/gi, '');
                        routeName = routeName.replace(/\(HK\)/gi, '');
                        routeName = routeName.replace(/HK-/gi, '');
                        routeName = routeName.replace(/-HK/gi, '');
                        // Remove empty parentheses like "UPS()" → "UPS"
                        routeName = routeName.replace(/\(\)/g, '');
                        // Also remove patterns like "UPS()-5000" → "UPS-5000" (remove empty parens before dashes)
                        routeName = routeName.replace(/\(\)-/g, '-');
                        routeName = routeName.replace(/\s+/g, ' ').trim();
                        if (beforeFinal !== routeName) {
                            logger.info(`    🔄 Final UPS cleanup: "${beforeFinal}" → "${routeName}"`);
                            addProcessingLog(`🔄 Final UPS cleanup: "${beforeFinal}" → "${routeName}"`);
                        }
                    }
                    
                    // Clean up extra spaces
                    routeName = routeName.replace(/\s+/g, ' ').trim();
                    // FINAL cleanup: Remove any remaining empty parentheses (catch-all) - MULTIPLE PASSES
                    const beforeFinalClean = routeName;
                    routeName = routeName.replace(/\(\)/g, ''); // First pass
                    routeName = routeName.replace(/\(\)-/g, '-'); // Remove empty parens before dashes
                    routeName = routeName.replace(/\(\)/g, ''); // Second pass to catch any remaining
                    routeName = routeName.replace(/\s+/g, ' ').trim();
                    if (beforeFinalClean !== routeName && beforeFinalClean.includes('()')) {
                        logger.info(`    🔧 FINAL cleanup removed empty parentheses: "${beforeFinalClean}" → "${routeName}"`);
                        addProcessingLog(`🔧 FINAL cleanup: "${beforeFinalClean}" → "${routeName}"`);
                    }
                    // CRITICAL: Make service_code UNIQUE - Shopify deduplicates by service_code!
                    // Use route index + price + days to ensure uniqueness
                    // Clean the base code: remove special chars, limit length, ensure it's valid XML
                    let baseCode = route.channelCode || route.channel_code;
                    if (!baseCode) {
                        baseCode = routeName.toUpperCase()
                            .replace(/[^A-Z0-9_]/g, '_')  // Replace special chars with underscore
                            .replace(/_+/g, '_')          // Collapse multiple underscores
                            .replace(/^_|_$/g, '')        // Remove leading/trailing underscores
                            .substring(0, 30);            // Limit length
                    }
                    // Create unique code: base + route index + price hash
                    const routeIndex = allAvailableRoutes.length;
                    const priceHash = Math.round(routePriceFinal * 100).toString().substring(0, 6);
                    const serviceCode = `${baseCode}_${routeIndex}_${priceHash}`.substring(0, 50); // Limit total length
                    
                    console.log(`   📦 Adding to allAvailableRoutes: ${routeName} (${routePriceFinal} CNY)`);
                    allAvailableRoutes.push({
                        _debug_source: 'BuckyDrop',
                        _debug_original_route: route,
                        service_name: routeName,
                        service_code: serviceCode,
                        priceFinal: routePriceFinal, // Price in CNY (RMB)
                        currency: 'CNY', // Always use CNY - Shopify will convert to checkout currency
                        minDays: minDays,
                        maxDays: maxDays,
                        route: route // Keep original route for reference
                    });
                    logger.info(`    ✓ Added route: ${routeName} (${serviceCode}) - ${routePriceFinal.toFixed(2)} CNY - ${minDays}-${maxDays} days`);
                }

        } catch (error) {
            addProcessingLog(`❌❌❌ ERROR IN BUCKYDROP TRY BLOCK ❌❌❌`, {
                error: error.message,
                stack: error.stack?.substring(0, 1000),
                name: error.name,
                code: error.code,
                targetCountry: targetCountry ? { name: targetCountry.name, code: targetCountry.code } : null,
                processedItemsCount: processedItems.length,
                combinedWeight: combinedWeight
            });
            logger.error(`Error calculating shipping for combined cart:`, error);
            logger.error(`Error message: ${error.message}`);
            logger.error(`Error stack: ${error.stack}`);
            return res.status(200).json({ rates: [] });
        }

        // Don't group - return ALL routes as separate options
        // Filter out dominated options (slower AND more expensive than another option)
        logger.info(`  📊 DEBUG: allAvailableRoutes.length = ${allAvailableRoutes.length}`);
        logger.info(`  📊 DEBUG: First few routes: ${JSON.stringify(allAvailableRoutes.slice(0, 3).map(r => ({ name: r.service_name, price: r.priceFinal, days: r.maxDays })), null, 2)}`);

        // Snapshot every raw route before any filtering, so the admin page can
        // show what BuckyDrop actually offered - not just what survived.
        const rawRoutesSnapshot = allAvailableRoutes.map(r => ({
            service_name: r.service_name,
            priceFinal: r.priceFinal,
            minDays: r.minDays,
            maxDays: r.maxDays
        }));

        // FILTERING RULE 0: Manually disabled services (managed from the admin page)
        // Each entry is matched as an UPPERCASE substring of the BuckyDrop service
        // name, so naming variants from the live feed are caught too.
        const optionSettings = await getShippingOptionSettings(shopDomain);
        const excludedServiceNames = (optionSettings.disabledServices || []).map(t => t.toUpperCase());
        const autoFiltersEnabled = optionSettings.autoFiltersEnabled !== false;

        const manuallyDisabled = {}; // service_name -> matched term
        for (let i = allAvailableRoutes.length - 1; i >= 0; i--) {
            const serviceNameUpper = (allAvailableRoutes[i].service_name || '').toUpperCase();
            const matchedTerm = excludedServiceNames.find(term => serviceNameUpper.includes(term));

            if (matchedTerm) {
                logger.info(`    🚫 Excluded route (matches "${matchedTerm}"): ${allAvailableRoutes[i].service_name}`);
                manuallyDisabled[allAvailableRoutes[i].service_name] = matchedTerm;
                allAvailableRoutes.splice(i, 1);
            }
        }

        // Duty-prepaid lines are never offered (Michael, 17 Nov 2026): every courier option carries the same
        // "import charges more likely" note, which would be wrong on a line that already covers them.
        for (let i = allAvailableRoutes.length - 1; i >= 0; i--) {
            if (/duties paid|duty-prepaid|DDP/i.test(allAvailableRoutes[i].service_name || '')) {
                manuallyDisabled[allAvailableRoutes[i].service_name] = 'DUTIES PAID';
                allAvailableRoutes.splice(i, 1);
            }
        }

        if (territory) {
            for (let i = allAvailableRoutes.length - 1; i >= 0; i--) {
                if (!TERRITORY_ROUTE_RE.test(allAvailableRoutes[i].service_name || '')) {
                    manuallyDisabled[allAvailableRoutes[i].service_name] = `NOT ${territory}`;
                    allAvailableRoutes.splice(i, 1);
                }
            }
        }

        addProcessingLog(`🚫 Excluded ${Object.keys(manuallyDisabled).length} route(s) by name`, {
            excludedTerms: excludedServiceNames,
            autoFiltersEnabled: autoFiltersEnabled,
            remainingRoutes: allAvailableRoutes.length
        });

        // FILTERING RULE 1: Hide "dominated" options
        // Hide option A if option B is BOTH faster (lower maxDays) AND cheaper
        // NOTE: We do NOT hide slow options just because they're slow - cheapest option should always be available
        // EXCEPTION: Always keep UPS, DHL, and FedEx even if dominated (customers expect premium carriers)
        const filteredRoutes = [];
        const premiumCarriers = ['UPS', 'DHL', 'FEDEX'];
        
        addProcessingLog(`🔍 Starting domination filter`, {
            totalRoutes: allAvailableRoutes.length,
            premiumCarriers: premiumCarriers
        });
        
        let dominatedCount = 0;
        let premiumKeptCount = 0;
        
        for (let i = 0; i < allAvailableRoutes.length; i++) {
            const routeA = allAvailableRoutes[i];
            
            // Check if this is a premium carrier that should always be shown
            const routeAUpper = routeA.service_name.toUpperCase();
            const isPremiumCarrier = premiumCarriers.some(carrier => routeAUpper.includes(carrier));
            
            // Skip domination check for premium carriers - always include them
            if (isPremiumCarrier) {
                filteredRoutes.push(routeA);
                premiumKeptCount++;
                logger.info(`    ✓ Kept premium carrier (always show): ${routeA.service_name}`);
                continue;
            }
            
            let isDominated = false;
            let dominatedBy = null;
            
            // Check if routeA is dominated by any other route
            for (let j = 0; j < allAvailableRoutes.length; j++) {
                if (i === j) continue; // Don't compare with itself
                
                const routeB = allAvailableRoutes[j];
                
                // RouteA is dominated if routeB is both faster (lower maxDays) AND cheaper
                if (routeB.maxDays < routeA.maxDays && routeB.priceFinal < routeA.priceFinal) {
                    isDominated = true;
                    dominatedBy = routeB.service_name;
                    dominatedCount++;
                    logger.info(`    ⏭️ Skipped route (dominated): ${routeA.service_name} - ${routeA.maxDays} days, $${routeA.priceFinal.toFixed(2)} (${routeB.service_name} is faster AND cheaper)`);
                    break;
                }
            }
            
            if (!isDominated) {
                filteredRoutes.push(routeA);
            }
        }
        
        addProcessingLog(`✅ Domination filter complete`, {
            inputRoutes: allAvailableRoutes.length,
            outputRoutes: filteredRoutes.length,
            dominatedCount: dominatedCount,
            premiumKeptCount: premiumKeptCount,
            removedCount: allAvailableRoutes.length - filteredRoutes.length
        });
        
        // Deduplicate by PRICE: if multiple options have the same price, keep only the fastest one
        // Round prices to nearest 50p (£0.50) for GBP, or nearest cent for other currencies
        // This prevents showing multiple options that round to the same displayed price
        const priceMap = new Map(); // rounded price -> fastest route at that price
        for (const route of filteredRoutes) {
            // Check if this is a premium carrier
            const routeUpper = route.service_name.toUpperCase();
            const isPremiumCarrier = premiumCarriers.some(carrier => routeUpper.includes(carrier));
            
            // Round to nearest 50p for GBP (to avoid showing £10.00 and £10.00 when they're actually different)
            // For other currencies, round to nearest cent
            let roundedPrice;
            if (checkoutCurrency === 'GBP') {
                // Round to nearest £0.50 (50p) for GBP
                roundedPrice = Math.round(route.priceFinal * 2) / 2;
            } else if (checkoutCurrency === 'USD') {
                // Round to nearest $0.50 for USD to deduplicate similar prices
                roundedPrice = Math.round(route.priceFinal * 2) / 2;
            } else {
                // Round to nearest cent (2 decimal places) for other currencies
                roundedPrice = Math.round(route.priceFinal * 100) / 100;
            }
            const existing = priceMap.get(roundedPrice);
            
            if (!existing) {
                // First route at this price point
                priceMap.set(roundedPrice, route);
            } else {
                // Check if existing is a premium carrier
                const existingUpper = existing.service_name.toUpperCase();
                const existingIsPremium = premiumCarriers.some(carrier => existingUpper.includes(carrier));
                
                // If either route is a premium carrier, keep both (add this one with a slightly different key)
                if (isPremiumCarrier || existingIsPremium) {
                    // Keep both premium carriers - add this one with a slightly different price key
                    priceMap.set(roundedPrice + 0.0001, route);
                    logger.info(`    ✓ Kept premium carrier (same price): ${route.service_name} - ${route.priceFinal.toFixed(2)} CNY`);
                } else {
                    // Neither is premium - compare delivery times - keep the faster one
                    // Use maxDays as the comparison (lower is better)
                    if (route.maxDays < existing.maxDays) {
                        // This route is faster, replace it
                        priceMap.set(roundedPrice, route);
                        logger.info(`    🔄 Replaced route at ${checkoutCurrency} ${roundedPrice.toFixed(2)}: ${existing.service_name} (${existing.maxDays} days) → ${route.service_name} (${route.maxDays} days) - faster delivery`);
                    } else if (route.maxDays === existing.maxDays) {
                        // Same max delivery time - compare minDays (lower is better)
                        if (route.minDays < existing.minDays) {
                            priceMap.set(roundedPrice, route);
                            logger.info(`    🔄 Replaced route at ${checkoutCurrency} ${roundedPrice.toFixed(2)}: ${existing.service_name} (${existing.minDays}-${existing.maxDays} days) → ${route.service_name} (${route.minDays}-${route.maxDays} days) - faster minimum delivery`);
                        } else if (route.minDays === existing.minDays) {
                            // Same delivery time range - prefer the one with tighter range (more reliable)
                            const existingRange = existing.maxDays - existing.minDays;
                            const routeRange = route.maxDays - route.minDays;
                            if (routeRange < existingRange) {
                                priceMap.set(roundedPrice, route);
                                logger.info(`    🔄 Replaced route at ${checkoutCurrency} ${roundedPrice.toFixed(2)}: ${existing.service_name} (${existing.minDays}-${existing.maxDays} days) → ${route.service_name} (${route.minDays}-${route.maxDays} days) - tighter delivery window`);
                            }
                            // Otherwise keep existing (first one found or already better)
                        }
                        // If existing has faster minDays, keep it (do nothing)
                    }
                    // If existing is faster, keep it (do nothing)
                }
            }
        }
        
        // Convert price map to array
        const priceDeduplicatedRoutes = Array.from(priceMap.values());
        logger.info(`  🔄 Deduplicated by price: ${filteredRoutes.length} routes → ${priceDeduplicatedRoutes.length} routes (kept fastest option per price point)`);
        
        addProcessingLog(`✅ Price deduplication complete`, {
            inputRoutes: filteredRoutes.length,
            outputRoutes: priceDeduplicatedRoutes.length,
            removedCount: filteredRoutes.length - priceDeduplicatedRoutes.length,
            currency: checkoutCurrency
        });
        
        // FILTERING RULE 3: Deduplicate by delivery time - if same or very similar delivery time, keep only cheapest
        // This handles cases where prices differ but delivery times are identical or very close
        // Shopify may display overlapping ranges as the same (e.g., "9-14 days"), so we deduplicate similar ranges
        // EXCEPTION: Always keep UPS, DHL, and FedEx even if similar delivery time to cheaper routes
        const timeDeduplicatedRoutes = [];
        
        for (const route of priceDeduplicatedRoutes) {
            // Check if this is a premium carrier
            const routeUpper = route.service_name.toUpperCase();
            const isPremiumCarrier = premiumCarriers.some(carrier => routeUpper.includes(carrier));
            
            let isDuplicate = false;
            
            // Check if this route has a similar delivery time range to an existing route
            for (let i = 0; i < timeDeduplicatedRoutes.length; i++) {
                const existingRoute = timeDeduplicatedRoutes[i];
                
                // Check if existing is a premium carrier
                const existingUpper = existingRoute.service_name.toUpperCase();
                const existingIsPremium = premiumCarriers.some(carrier => existingUpper.includes(carrier));
                
                // If maxDays are the same or very close (within 2 days), and minDays are close (within 3 days)
                // Consider them similar enough to deduplicate
                const maxDaysDiff = Math.abs(route.maxDays - existingRoute.maxDays);
                const minDaysDiff = Math.abs(route.minDays - existingRoute.minDays);
                
                // If ranges are very similar (within 2 days for max, 3 days for min), deduplicate
                if (maxDaysDiff <= 2 && minDaysDiff <= 3) {
                    // If either route is a premium carrier, keep both
                    if (isPremiumCarrier || existingIsPremium) {
                        // Don't deduplicate - keep both premium carriers
                        logger.info(`    ✓ Kept premium carrier (similar delivery time): ${route.service_name} (${route.minDays}-${route.maxDays} days, ${route.priceFinal.toFixed(2)} CNY)`);
                        break; // Exit loop, will add route below
                    }
                    
                    // Neither is premium - keep the cheaper one
                    if (route.priceFinal < existingRoute.priceFinal) {
                        // Replace existing with this cheaper route
                        timeDeduplicatedRoutes[i] = route;
                        logger.info(`    🔄 Deduplicated by similar delivery time: ${existingRoute.service_name} (${existingRoute.minDays}-${existingRoute.maxDays} days, ${existingRoute.priceFinal.toFixed(2)} CNY) → ${route.service_name} (${route.minDays}-${route.maxDays} days, ${route.priceFinal.toFixed(2)} CNY) - cheaper`);
                    } else {
                        logger.info(`    ⏭️ Skipped route (similar delivery time but more expensive): ${route.service_name} (${route.minDays}-${route.maxDays} days, ${route.priceFinal.toFixed(2)} CNY) vs ${existingRoute.service_name} (${existingRoute.minDays}-${existingRoute.maxDays} days, ${existingRoute.priceFinal.toFixed(2)} CNY)`);
                    }
                    isDuplicate = true;
                    break;
                }
            }
            
            if (!isDuplicate) {
                timeDeduplicatedRoutes.push(route);
                logger.info(`    ✓ Added to time-deduplicated routes: ${route.service_name} (${route.minDays}-${route.maxDays} days, ${route.priceFinal.toFixed(2)} CNY)`);
            }
        }
        
        logger.info(`  🔄 Deduplicated by delivery time: ${priceDeduplicatedRoutes.length} routes → ${timeDeduplicatedRoutes.length} routes (kept cheapest option per similar delivery time)`);
        
        addProcessingLog(`✅ Time deduplication complete`, {
            inputRoutes: priceDeduplicatedRoutes.length,
            outputRoutes: timeDeduplicatedRoutes.length,
            removedCount: priceDeduplicatedRoutes.length - timeDeduplicatedRoutes.length
        });
        
        // FILTERING RULE 4: If two options are within 10% price difference, keep only the faster one
        // This reduces clutter while keeping meaningful price differences
        // EXCEPTION: Always keep UPS, DHL, and FedEx even if within 10% price of faster routes
        const priceProximityFilteredRoutes = [];
        for (const route of timeDeduplicatedRoutes) {
            // Check if this is a premium carrier
            const routeUpper = route.service_name.toUpperCase();
            const isPremiumCarrier = premiumCarriers.some(carrier => routeUpper.includes(carrier));
            
            let shouldKeep = true;
            
            // Check if this route should be filtered out by comparing with existing routes
            for (const existingRoute of priceProximityFilteredRoutes) {
                // Check if existing is a premium carrier
                const existingUpper = existingRoute.service_name.toUpperCase();
                const existingIsPremium = premiumCarriers.some(carrier => existingUpper.includes(carrier));
                
                // If either is a premium carrier, skip the proximity filter (keep both)
                if (isPremiumCarrier || existingIsPremium) {
                    continue; // Skip this comparison, keep both routes
                }
                
                const priceDiff = Math.abs(route.priceFinal - existingRoute.priceFinal);
                const minPrice = Math.min(route.priceFinal, existingRoute.priceFinal);
                const priceDiffPercent = minPrice > 0 ? (priceDiff / minPrice) * 100 : 0;
                
                // If prices are within 10% of each other
                if (priceDiffPercent <= 10) {
                    // Keep the faster one (lower maxDays)
                    if (route.maxDays < existingRoute.maxDays) {
                        // This route is faster - replace the slower one
                        const index = priceProximityFilteredRoutes.indexOf(existingRoute);
                        priceProximityFilteredRoutes[index] = route;
                        logger.info(`    🔄 Price proximity filter: ${existingRoute.service_name} (${existingRoute.maxDays} days, ${existingRoute.priceFinal.toFixed(2)} CNY) → ${route.service_name} (${route.maxDays} days, ${route.priceFinal.toFixed(2)} CNY) - faster (${priceDiffPercent.toFixed(1)}% price difference)`);
                    } else {
                        // Existing route is faster - skip this one
                        logger.info(`    ⏭️ Skipped route (within 10% price but slower): ${route.service_name} (${route.maxDays} days, ${route.priceFinal.toFixed(2)} CNY) vs ${existingRoute.service_name} (${existingRoute.maxDays} days, ${existingRoute.priceFinal.toFixed(2)} CNY) - ${priceDiffPercent.toFixed(1)}% price difference`);
                    }
                    shouldKeep = false;
                    break;
                }
            }
            
            if (shouldKeep) {
                priceProximityFilteredRoutes.push(route);
            }
        }
        
        logger.info(`  🔄 Price proximity filter (10%): ${timeDeduplicatedRoutes.length} routes → ${priceProximityFilteredRoutes.length} routes (kept faster option when prices within 10%)`);
        
        addProcessingLog(`✅ Price proximity filter complete`, {
            inputRoutes: timeDeduplicatedRoutes.length,
            outputRoutes: priceProximityFilteredRoutes.length,
            removedCount: timeDeduplicatedRoutes.length - priceProximityFilteredRoutes.length,
            threshold: '10%'
        });
        
        // FILTERING RULE 5: Deduplicate by carrier - but ALWAYS show all DHL, UPS, and FedEx options
        // Only deduplicate Aramex and EMS (keep cheapest per carrier)
        // NOTE: ePacket options are NOT deduplicated - show multiple if they offer different value (faster vs cheaper)
        const carrierMap = new Map(); // carrier name -> cheapest route (only for Aramex/EMS)
        const alwaysShowCarriers = ['UPS', 'DHL', 'FEDEX']; // Always show all options for these carriers
        const deduplicatedRoutes = [];
        
        for (const route of priceProximityFilteredRoutes) {
            // Extract carrier name from service name (e.g., "UPS(HK)-5000" -> "UPS", "HK DHL Preferential Line" -> "DHL")
            let carrierName = '';
            const serviceNameUpper = route.service_name.toUpperCase();
            
            // Extract carrier name from service name
            if (serviceNameUpper.includes('UPS')) {
                carrierName = 'UPS';
            } else if (serviceNameUpper.includes('DHL')) {
                carrierName = 'DHL';
            } else if (serviceNameUpper.includes('FEDEX')) {
                carrierName = 'FEDEX';
            } else if (serviceNameUpper.includes('ARAMEX')) {
                carrierName = 'ARAMEX';
            } else if (serviceNameUpper.includes('EMS')) {
                carrierName = 'EMS';
            }
            
            // Always show DHL, UPS, and FedEx - don't deduplicate
            if (alwaysShowCarriers.includes(carrierName)) {
                deduplicatedRoutes.push(route);
            }
            // Deduplicate Aramex and EMS (keep cheapest per carrier)
            else if (carrierName === 'ARAMEX' || carrierName === 'EMS') {
                const existing = carrierMap.get(carrierName);
                if (!existing || route.priceFinal < existing.priceFinal) {
                    carrierMap.set(carrierName, route);
                }
            }
            // No carrier match (including ePacket), keep the route as-is
            else {
                deduplicatedRoutes.push(route);
            }
        }
        
        // Add deduplicated Aramex and EMS routes
        for (const route of carrierMap.values()) {
            deduplicatedRoutes.push(route);
        }
        
        logger.info(`  🔄 Carrier deduplication: ${priceProximityFilteredRoutes.length} routes → ${deduplicatedRoutes.length} routes (always show DHL/UPS/FedEx, deduplicate Aramex/EMS)`);
        
        addProcessingLog(`✅ Carrier deduplication complete`, {
            inputRoutes: priceProximityFilteredRoutes.length,
            outputRoutes: deduplicatedRoutes.length,
            removedCount: priceProximityFilteredRoutes.length - deduplicatedRoutes.length,
            alwaysShowCarriers: alwaysShowCarriers
        });
        
        // Final deduplication: Shopify deduplicates by service_name, so we need to ensure unique service_names
        // For DHL/UPS/FedEx, keep only the cheapest option per carrier name
        // Sort by price first (cheapest first) so we keep the cheapest duplicate
        const sortedForDedup = [...deduplicatedRoutes].sort((a, b) => {
            if (a.priceFinal !== b.priceFinal) {
                return a.priceFinal - b.priceFinal;
            }
            return a.maxDays - b.maxDays;
        });
        
        const finalDeduplicatedRoutes = [];
        const seenServiceNames = new Set();
        
        for (const route of sortedForDedup) {
            const serviceNameUpper = route.service_name.toUpperCase();
            const isPremiumCarrier = premiumCarriers.some(carrier => serviceNameUpper.includes(carrier));
            
            // For premium carriers, if we've already seen this exact service_name, skip duplicates
            // Keep the first one (cheapest due to sorting above)
            if (isPremiumCarrier && seenServiceNames.has(route.service_name)) {
                logger.info(`    ⏭️ Skipped duplicate premium carrier: ${route.service_name} (already included - keeping cheaper one)`);
                continue;
            }
            
            seenServiceNames.add(route.service_name);
            finalDeduplicatedRoutes.push(route);
        }
        
        // When auto-filters are switched off from the admin page, bypass rules 1-5
        // and quote every route that survived the manual exclusion list. Raw routes
        // already carry unique service_codes, so Shopify will not collapse them.
        const uniqueRoutes = [...(autoFiltersEnabled ? finalDeduplicatedRoutes : allAvailableRoutes)];

        // Put back any service the merchant force-enabled that the rules removed.
        // An entry may be scoped to one destination with a country prefix, e.g. "IN:YANWEN" (Michael, 26 Nov 2026:
        // offer Yanwen Air Cargo in India only, shown as plain "Standard air"). Unprefixed entries apply everywhere.
        const destCountryUpper = String(destCountry || '').toUpperCase();
        const forcedServiceNames = (optionSettings.forcedServices || [])
            .map(t => t.toUpperCase())
            .map(t => {
                const m = t.match(/^([A-Z]{2}):(.+)$/);
                if (!m) return t;
                return m[1] === destCountryUpper ? m[2] : null;
            })
            .filter(Boolean);
        const forcedBack = new Set();
        if (forcedServiceNames.length > 0) {
            const alreadyQuoted = new Set(uniqueRoutes.map(r => r.service_name));
            for (const route of allAvailableRoutes) {
                if (alreadyQuoted.has(route.service_name)) continue;
                const upper = (route.service_name || '').toUpperCase();
                if (forcedServiceNames.some(term => upper.includes(term))) {
                    uniqueRoutes.push(route);
                    alreadyQuoted.add(route.service_name);
                    forcedBack.add(route.service_name);
                    logger.info(`    ➕ Force-enabled route: ${route.service_name}`);
                }
            }
        }

        // Work out why each raw route did or did not reach checkout, and stash it
        // for the admin page. Each stage is checked in pipeline order so the first
        // stage that dropped a route is the one reported.
        try {
            const survivedFinal = new Set(uniqueRoutes.map(r => r.service_name));
            const stages = autoFiltersEnabled ? [
                { names: new Set(filteredRoutes.map(r => r.service_name)), rule: 'Rule 1 - dominated (another option is both faster and cheaper)' },
                { names: new Set(priceDeduplicatedRoutes.map(r => r.service_name)), rule: 'Rule 2 - duplicate price (a cheaper or faster option shares this price)' },
                { names: new Set(timeDeduplicatedRoutes.map(r => r.service_name)), rule: 'Rule 3 - similar delivery time (a cheaper option arrives just as fast)' },
                { names: new Set(priceProximityFilteredRoutes.map(r => r.service_name)), rule: 'Rule 4 - within 10% of a faster option' },
                { names: new Set(deduplicatedRoutes.map(r => r.service_name)), rule: 'Rule 5 - duplicate carrier (cheapest kept per carrier)' }
            ] : [];

            const analysedRoutes = rawRoutesSnapshot.map(raw => {
                const entry = {
                    service_name: raw.service_name,
                    priceCNY: Number(raw.priceFinal.toFixed(2)),
                    priceWithBuffer: Number((raw.priceFinal * 1.13).toFixed(2)),
                    minDays: raw.minDays,
                    maxDays: raw.maxDays,
                    visible: survivedFinal.has(raw.service_name),
                    hiddenBy: null
                };

                if (manuallyDisabled[raw.service_name]) {
                    entry.hiddenBy = `Turned off by you (matched "${manuallyDisabled[raw.service_name]}")`;
                    entry.manuallyDisabled = true;
                } else if (forcedBack.has(raw.service_name)) {
                    entry.forced = true;
                } else if (!entry.visible) {
                    const killedAt = stages.find(stage => !stage.names.has(raw.service_name));
                    entry.hiddenBy = killedAt ? killedAt.rule : 'Removed by final deduplication';
                }

                return entry;
            });

            // BuckyDrop returns each service twice (consolidated and individual),
            // and Shopify collapses them by name anyway. Show one row per service:
            // keep the cheapest instance, and treat it as visible if any instance was.
            const byName = new Map();
            for (const route of analysedRoutes) {
                const existing = byName.get(route.service_name);
                if (!existing) {
                    byName.set(route.service_name, { ...route, duplicateCount: 1 });
                    continue;
                }
                existing.duplicateCount++;
                existing.visible = existing.visible || route.visible;
                existing.forced = existing.forced || route.forced;
                if (route.priceCNY < existing.priceCNY) {
                    existing.priceCNY = route.priceCNY;
                    existing.priceWithBuffer = route.priceWithBuffer;
                    existing.minDays = route.minDays;
                    existing.maxDays = route.maxDays;
                }
                if (existing.visible) existing.hiddenBy = null;
            }
            const uniqueAnalysed = [...byName.values()].sort((a, b) => a.priceCNY - b.priceCNY);

            const destinationCode = rateData?.destination?.country_code || rateData?.destination?.country || 'unknown';
            lastFilterAnalysis[destinationCode] = {
                timestamp: new Date().toISOString(),
                shop: shopDomain,
                destination: destinationCode,
                autoFiltersEnabled: autoFiltersEnabled,
                disabledServices: excludedServiceNames,
                totalRawRoutes: rawRoutesSnapshot.length,
                uniqueServiceCount: uniqueAnalysed.length,
                visibleCount: uniqueAnalysed.filter(r => r.visible).length,
                routes: uniqueAnalysed
            };
        } catch (analysisError) {
            // Never let the admin instrumentation break a live rate quote
            logger.warn(`Filter analysis failed (rates unaffected): ${analysisError.message}`);
        }

        logger.info(`  ✓ Found ${allAvailableRoutes.length} total routes, ${filteredRoutes.length} non-dominated routes, ${priceDeduplicatedRoutes.length} after price deduplication, ${timeDeduplicatedRoutes.length} after time deduplication, ${priceProximityFilteredRoutes.length} after price proximity filter, ${deduplicatedRoutes.length} after carrier deduplication, returning all ${uniqueRoutes.length} options`);
        logger.info(`  📊 DEBUG: Routes being returned: ${JSON.stringify(uniqueRoutes.map(r => ({ name: r.service_name, price: r.priceFinal, code: r.service_code })), null, 2)}`);
        
        addProcessingLog(`✅ Final deduplication complete`, {
            totalRoutes: allAvailableRoutes.length,
            afterDomination: filteredRoutes.length,
            afterPriceDedup: priceDeduplicatedRoutes.length,
            afterTimeDedup: timeDeduplicatedRoutes.length,
            afterProximity: priceProximityFilteredRoutes.length,
            afterCarrierDedup: deduplicatedRoutes.length,
            finalUniqueRoutes: uniqueRoutes.length,
            finalRoutes: uniqueRoutes.map(r => ({
                name: r.service_name,
                price: r.priceFinal,
                code: r.service_code,
                minDays: r.minDays,
                maxDays: r.maxDays
            }))
        });

        // Build JSON response directly (Shopify expects JSON format)
        const responseJson = {
            rates: []
        };

        // Add all unique routes as shipping options (CONSOLIDATED - all items together)
        logger.info(`  💰 Converting prices to cents for JSON response:`);
        addProcessingLog(`💰 Converting ${uniqueRoutes.length} routes to Shopify format`);

        // Checkout names collapse some routes into one ("Europe DHL Route-Y" and "DHL" are both "DHL"):
        // keep the cheapest of each so the customer never sees two identical rows.
        const byCheckoutName = new Map();
        for (const route of uniqueRoutes) {
            const shown = checkoutName(route.service_name);
            const prev = byCheckoutName.get(shown);
            if (!prev || route.priceFinal < prev.priceFinal) byCheckoutName.set(shown, route);
        }
        // Michael, 1 Dec 2026: Australia gets no UPS or DHL options (and no duties wording, below).
        const destCcAll = String(rateData?.destination?.country_code || rateData?.destination?.country || '').toUpperCase();
        const checkoutRoutes = [...byCheckoutName.entries()]
            .map(([shown, route]) => ({ ...route, checkout_name: shown }))
            .filter(r => !(destCcAll === 'AU' && /\b(UPS|DHL)\b/i.test(`${r.checkout_name} ${r.service_name}`)))
            .sort((a, b) => a.priceFinal - b.priceFinal);

        // US$25 off shipping: subtotal from Shopify's item prices (cents, request currency) in USD.
        let offCny = 0;   // discount per option, in the CNY the rates are quoted in
        try {
            // itemArray is rebuilt without prices by now, so read Shopify's own item list.
            const raw = rateData.items || [];
            const priced = Array.isArray(raw) ? raw : [].concat(raw.item || raw);
            const subCents = priced.reduce((t, it) => t + (Number(it.price) || 0) * (Number(it.quantity) || 1), 0);
            const toUsd = await rateToUsd(rateData.currency);
            const subtotalUsd = toUsd ? subCents / 100 * toUsd : 0;
            if (subtotalUsd >= FREE_SHIP_MIN_USD) offCny = FREE_SHIP_MAX_USD / (await cnyToUsd());
            addProcessingLog(`🎁 Shipping discount: subtotal US$${subtotalUsd.toFixed(2)} (${rateData.currency}) -> ${offCny ? 'US$25 off' : 'none'}`);
        } catch (e) {
            logger.warn(`Shipping discount check failed: ${e.message}`);
        }

        for (const route of checkoutRoutes) {
            // Add 13% buffer to shipping prices
            const priceWithBuffer = route.priceFinal * 1.13;
            // Round to nearest cent (exact conversion, no rounding up)
            const priceCents = Math.round(priceWithBuffer * 100);
            logger.info(`    Route: ${route.service_name} | Price: ${route.priceFinal.toFixed(2)} ${route.currency} → ${priceWithBuffer.toFixed(2)} ${route.currency} (+13%) = ${priceCents} cents`);
            
            // Delivery window = processing time (PROCESSING_DAYS_*, 2 to 5 calendar days) + the route's transit.
            // Shopify ignores a bare date here; it needs "YYYY-MM-DD HH:MM:SS +0000".
            // Transit is BuckyDrop's own calendar-day figure (see addCalendarDays above).
            const destToday = destinationToday(rateData?.destination?.country_code || rateData?.destination?.country);
            const minDate = addCalendarDays(destToday, PROCESSING_DAYS_MIN + (Number(route.minDays) || 5));
            const maxDate = addCalendarDays(destToday, PROCESSING_DAYS_MAX + (Number(route.maxDays) || 15));
            
            const isCheapest = checkoutRoutes.indexOf(route) < 2;   // the two cheapest (sorted by price above)
            const discCents = offCny && isCheapest ? Math.max(0, priceCents - Math.round(offCny * 100)) : priceCents;
            const rateEntry = {
                // Michael, 17 Nov: "hard to digest". Plain carrier name, the credit as its own short sentence first.
                service_name: route.checkout_name,
                ...(() => {
                    const parts = [];
                    if (offCny && isCheapest) parts.push(`US$${FREE_SHIP_MAX_USD} shipping credit applied.`);
                    const nParcels = route.route && route.route.splitParcels;
                    if (nParcels > 1) parts.push(`Ships as ${nParcels} parcels.`);
                    // Michael, 1 Dec 2026 (replaces the 24 Nov US DHL/UPS note): every option outside Australia says
                    // whether import taxes and duties are included, from BuckyDrop's own route data. Australia: no wording.
                    if (destCcAll !== 'AU') {
                        parts.push(dutiesIncluded(route) ? 'Import taxes and duties included.' : 'Import taxes and duties excluded.');
                    }
                    return parts.length ? { description: parts.join(' ') } : {};
                })(),
                service_code: route.service_code,
                total_price: discCents.toString(), // Ensure total_price is a string in cents
                currency: route.currency,
                min_delivery_date: shopifyDeliveryDate(minDate),
                max_delivery_date: shopifyDeliveryDate(maxDate),
            };
            
            responseJson.rates.push(rateEntry);
            logger.info(`  ✓ Added consolidated rate: ${route.service_name} - ${route.currency} ${priceWithBuffer.toFixed(2)} (${priceCents} cents, +13% buffer) - ${route.minDays}-${route.maxDays} days`);
            
            addProcessingLog(`✅ Added consolidated rate`, {
                serviceName: rateEntry.service_name,
                serviceCode: rateEntry.service_code,
                priceCents: priceCents,
                priceCNY: priceWithBuffer.toFixed(2),
                originalPriceCNY: route.priceFinal.toFixed(2),
                bufferPercent: 13,
                currency: route.currency,
                minDate: rateEntry.min_delivery_date,
                maxDate: rateEntry.max_delivery_date,
                minDays: route.minDays,
                maxDays: route.maxDays
            });
        }
        
        addProcessingLog(`✅ Consolidated rates added to response`, {
            count: responseJson.rates.length
        });

        // If no rates found, return empty JSON response
        console.log(`🔵 FINAL CHECK BEFORE RETURN:`);
        console.log(`   responseJson.rates.length = ${responseJson.rates.length}`);
        console.log(`   allAvailableRoutes.length = ${allAvailableRoutes ? allAvailableRoutes.length : 'undefined'}`);
        console.log(`   uniqueRoutes.length = ${uniqueRoutes ? uniqueRoutes.length : 'undefined'}`);
        
        addProcessingLog(`🔍 Final check before returning response`, {
            ratesCount: responseJson.rates.length,
            allAvailableRoutesCount: allAvailableRoutes ? allAvailableRoutes.length : 0,
            uniqueRoutesCount: uniqueRoutes ? uniqueRoutes.length : 0,
            routesAdded: routesAdded || 0,
            routesSkipped: routesSkipped || 0,
        });
        
        if (responseJson.rates.length === 0) {
            console.log('❌❌❌ NO RATES FOUND ❌❌❌');
            console.log(`Shop: ${shopDomain}`);
            console.log(`Processed Items: ${processedItems.length}`);
            console.log(`All Available Routes: ${allAvailableRoutes ? allAvailableRoutes.length : 'undefined'}`);
            console.log(`Unique Routes: ${uniqueRoutes ? uniqueRoutes.length : 'undefined'}`);
            console.log(`Routes Added: ${routesAdded || 'N/A'}, Routes Skipped: ${routesSkipped || 'N/A'}`);
            logger.warn(`No shipping rates found for ${shopDomain} - returning empty rates array`);
            logger.warn(`  Reason: processedItems=${processedItems.length}, allAvailableRoutes=${allAvailableRoutes ? allAvailableRoutes.length : 'undefined'}, uniqueRoutes=${uniqueRoutes ? uniqueRoutes.length : 'undefined'}`);
            
            addProcessingLog(`❌❌❌ NO RATES FOUND - RETURNING EMPTY ❌❌❌`, {
                shop: shopDomain,
                processedItemsCount: processedItems.length,
                allAvailableRoutesCount: allAvailableRoutes ? allAvailableRoutes.length : 0,
                uniqueRoutesCount: uniqueRoutes ? uniqueRoutes.length : 0,
                routesAdded: routesAdded || 0,
                routesSkipped: routesSkipped || 0,
                consolidatedResultExists: !!consolidatedResult,
                consolidatedAllRoutesCount: consolidatedResult?.allRoutes ? consolidatedResult.allRoutes.length : 0
            });
            
            res.set('Content-Type', 'application/json; charset=utf-8');
            return res.status(200).json({ rates: [] });
        }
        
        addProcessingLog(`✅ Final response prepared`, {
            totalRates: responseJson.rates.length,
            ratesPreview: responseJson.rates.slice(0, 10).map(r => ({
                serviceName: r.service_name,
                priceCents: r.total_price,
                currency: r.currency
            }))
        });

        const responseTime = Date.now() - startTime;
        
        // CRITICAL: Build JSON response (Shopify prefers JSON over XML)
        const jsonResponse = responseJson;
        
        // Cache the results for future requests (before sending response)
        // TEMPORARILY DISABLED FOR DEBUGGING
        // setCachedRates(cacheKey, jsonResponse.rates);
        console.log(`⚠️ CACHE SETTING DISABLED FOR DEBUGGING`);
        
        // CRITICAL: Check if response was already sent
        if (res.headersSent) {
            logger.error('❌ Response already sent! Cannot send again.');
            return;
        }
        
        // CRITICAL: Set status code and ALL headers BEFORE sending
        res.status(200);
        const compactJson = JSON.stringify(jsonResponse);
        res.set({
            'Content-Type': 'application/json; charset=utf-8',
            'Content-Length': Buffer.byteLength(compactJson, 'utf8').toString(),
            'Cache-Control': 'no-cache, no-store, must-revalidate',
            'Pragma': 'no-cache',
            'Expires': '0'
        });
        
        // CRITICAL: Send JSON response IMMEDIATELY
        res.send(compactJson);
        
        // Log AFTER sending (async, won't delay response)
        setImmediate(() => {
            const totalTime = Date.now() - startTime;
            // Only calculate processing time if variables are defined (not cached response)
            if (typeof shopifyApiTime !== 'undefined' && typeof buckyDropTime !== 'undefined') {
                const processingTime = totalTime - shopifyApiTime - buckyDropTime;
                logger.info(`✅ Response sent: ${jsonResponse.rates.length} rates in ${totalTime}ms`);
                logger.info(`⏱️ Full timing: Shopify=${shopifyApiTime}ms, BuckyDrop=${buckyDropTime}ms, Processing=${processingTime}ms, Total=${totalTime}ms`);
                
                addProcessingLog(`✅✅✅ RESPONSE SENT SUCCESSFULLY ✅✅✅`, {
                    ratesCount: jsonResponse.rates.length,
                    totalTime: totalTime,
                    shopifyApiTime: shopifyApiTime,
                    buckyDropTime: buckyDropTime,
                    processingTime: processingTime,
                    consolidatedTime: consolidatedTime || 0,
                    individualTime: individualTime || 0,
                    responseSize: Buffer.byteLength(compactJson, 'utf8')
                });
            } else {
                logger.info(`✅ Response sent: ${jsonResponse.rates.length} rates in ${totalTime}ms`);
                
                addProcessingLog(`✅✅✅ RESPONSE SENT SUCCESSFULLY ✅✅✅`, {
                    ratesCount: jsonResponse.rates.length,
                    totalTime: totalTime,
                    responseSize: Buffer.byteLength(compactJson, 'utf8')
                });
            }
        });
        
        return;

    } catch (error) {
        addProcessingLog(`❌❌❌ CARRIER SERVICE ERROR (OUTER CATCH)`, {
            error: error.message,
            stack: error.stack?.substring(0, 1000),
            name: error.name,
            code: error.code,
            shop: req.query.shop || 'unknown',
            destination: req.body.rate?.destination?.country_code || req.body.rate?.destination?.country || 'unknown'
        });
        logger.error('❌❌❌ Carrier service error:', error);
        logger.error('❌❌❌ Error message:', error.message);
        logger.error('❌❌❌ Error stack:', error.stack);
        
        // Return proper error JSON format for Shopify
        const errorResponse = {
            rates: [] // Return empty rates array on error
        };
        
        if (!res.headersSent) {
            res.status(200).json(errorResponse); // Shopify expects 200 even on errors
        } else {
            logger.error('❌ Cannot send error response - headers already sent');
        }
    }
});

/**
 * POST /api/shipping/register-carrier-service
 * Register the carrier service with Shopify
 */
router.post('/register-carrier-service', async (req, res) => {
    try {
        const { shop } = req.body;
        
        if (!shop) {
            return res.status(400).json({ error: 'Shop domain required' });
        }

        // Get shop access token - check environment variable first (simple approach), then Shop model (OAuth)
        let accessToken = process.env.SHOPIFY_ACCESS_TOKEN;
        let shopData = null;
        
        if (!accessToken) {
            shopData = await Shop.findOne({ domain: shop });
            if (!shopData || !shopData.accessToken) {
                return res.status(401).json({ 
                    error: 'Shop not authenticated. Either set SHOPIFY_ACCESS_TOKEN in .env or complete OAuth.' 
                });
            }
            accessToken = shopData.accessToken;
        } else {
            // Still try to get shop data for saving carrierServiceId
            shopData = await Shop.findOne({ domain: shop });
        }

        // Initialize Shopify API client
        const shopify = shopifyApi({
            apiKey: process.env.SHOPIFY_API_KEY,
            apiSecretKey: process.env.SHOPIFY_API_SECRET,
            scopes: process.env.SHOPIFY_SCOPES?.split(',') || [],
            hostName: process.env.SHOPIFY_APP_URL || 'http://localhost:3001',
            apiVersion: ApiVersion.April23,
        });

        const session = {
            shop: shop,
            accessToken: accessToken,
        };

        const client = new shopify.clients.Rest({ session });

        // Carrier service callback URL (must be publicly accessible)
        // CRITICAL: Shopify sends shop domain in X-Shopify-Shop-Domain header, NOT query param
        // Query params in callback_url can cause Shopify to reject responses
        const appUrl = process.env.SHOPIFY_APP_URL || 'http://localhost:3001';
        const callbackUrl = `${appUrl}/api/shipping/carrier-service`;

        logger.info(`Registering carrier service with callback URL: ${callbackUrl}`);

        // Check if carrier service already exists
        try {
            const existingResponse = await client.get({ path: 'carrier_services' });
            const existingServices = existingResponse.body.carrier_services || [];
            const existingBuckyDrop = existingServices.find(cs => 
                cs.name === 'BuckyDrop Shipping' || 
                cs.callback_url?.includes('buckydrop')
            );
            
            if (existingBuckyDrop) {
                // Check if callback URL needs updating
                const needsUpdate = existingBuckyDrop.callback_url !== callbackUrl;
                
                if (needsUpdate) {
                    logger.info(`Carrier service exists but callback URL is outdated. Updating...`);
                    logger.info(`  Old URL: ${existingBuckyDrop.callback_url}`);
                    logger.info(`  New URL: ${callbackUrl}`);
                    
                    // Update existing carrier service
                    try {
                        const updateResponse = await client.put({
                            path: `carrier_services/${existingBuckyDrop.id}`,
                            data: {
                                carrier_service: {
                                    callback_url: callbackUrl,
                                    format: 'json'
                                }
                            }
                        });
                        
                        logger.info(`✅ Carrier service updated successfully`);
                        shopData.carrierServiceId = existingBuckyDrop.id.toString();
                        await shopData.save();
                        
                        return res.json({
                            success: true,
                            carrierService: updateResponse.body.carrier_service,
                            message: 'Carrier service updated with new callback URL',
                            updated: true
                        });
                    } catch (updateError) {
                        logger.error('Failed to update carrier service:', updateError);
                        // Fall through to delete and recreate
                        logger.info('Will delete and recreate carrier service...');
                        
                        // Delete old service
                        try {
                            await client.delete({ path: `carrier_services/${existingBuckyDrop.id}` });
                            logger.info(`Deleted old carrier service: ${existingBuckyDrop.id}`);
                        } catch (deleteError) {
                            logger.warn('Could not delete old carrier service:', deleteError.message);
                        }
                    }
                } else {
                    // URL is correct, just return existing
                    logger.info(`Carrier service already registered with correct URL: ${existingBuckyDrop.id}`);
                    shopData.carrierServiceId = existingBuckyDrop.id.toString();
                    await shopData.save();
                    
                    return res.json({
                        success: true,
                        carrierService: existingBuckyDrop,
                        message: 'Carrier service already registered',
                        alreadyExists: true
                    });
                }
            }
        } catch (checkError) {
            logger.warn('Could not check for existing carrier services:', checkError.message);
        }

        // Create carrier service
        const carrierServiceData = {
            carrier_service: {
                name: 'BuckyDrop Shipping',
                callback_url: callbackUrl,
                service_discovery: false,
                format: 'json', // Use JSON instead of XML - Shopify's modern standard
            }
        };

        logger.info(`Creating carrier service with data: ${JSON.stringify(carrierServiceData, null, 2)}`);

        let response;
        try {
            response = await client.post({
                path: 'carrier_services',
                data: carrierServiceData,
            });
        } catch (apiError) {
            logger.error('Shopify API error creating carrier service:', {
                status: apiError.response?.status,
                statusText: apiError.response?.statusText,
                body: apiError.response?.body,
                message: apiError.message
            });
            throw new Error(`Shopify API error: ${apiError.response?.body?.errors?.[0]?.message || apiError.message}`);
        }

        logger.info(`✅ Carrier service registered for ${shop}: ${response.body.carrier_service.id}`);
        logger.info(`Full response: ${JSON.stringify(response.body, null, 2)}`);

        const carrierService = response.body.carrier_service;
        
        // Verify the service was created correctly
        if (!carrierService.id) {
            throw new Error('Carrier service created but no ID returned');
        }

        // Save carrier service ID to shop
        shopData.carrierServiceId = carrierService.id.toString();
        await shopData.save();

        // Verify it was saved
        logger.info(`Saved carrier service ID ${shopData.carrierServiceId} to database`);

        res.json({
            success: true,
            carrierService: carrierService,
            message: 'Carrier service registered successfully',
            instructions: 'Go to Settings > Shipping & delivery > Manage rates for your shipping zone > Add rate > Use carrier or app to calculate rates > Select "BuckyDrop Shipping"'
        });

        } catch (error) {
            logger.error('Register carrier service error:', error);
            logger.error('Error details:', {
                message: error.message,
                status: error.response?.status,
                statusText: error.response?.statusText,
                body: error.response?.body,
                stack: error.stack
            });
            
            let errorMessage = error.message;
            let errorDetails = error.response?.body || null;
            let needsReauth = false;
            
            // Check if it's a scope approval issue
            if (error.message && error.message.includes('merchant approval')) {
                errorMessage = 'Shipping scopes need merchant approval. Please re-authenticate to approve shipping permissions.';
                needsReauth = true;
            } else if (error.response?.status === 401 || error.response?.status === 403) {
                errorMessage = 'Authentication failed. Please re-authenticate your app.';
                needsReauth = true;
            } else if (error.response?.status === 422) {
                errorMessage = `Validation error: ${error.response?.body?.errors?.[0]?.message || error.message}`;
            } else if (error.message.includes('callback_url')) {
                errorMessage = 'Callback URL must be publicly accessible (HTTPS). Check SHOPIFY_APP_URL in your .env file.';
            }
            
            res.status(500).json({ 
                error: 'Failed to register carrier service', 
                details: errorMessage,
                needsReauth: needsReauth,
                reauthUrl: needsReauth ? `/api/auth/shopify?shop=${shop}` : null,
                response: errorDetails
            });
        }
});

/**
 * POST /api/shipping/test-carrier-service
 * Test endpoint to simulate Shopify carrier service request
 */
router.post('/test-carrier-service', express.json(), async (req, res) => {
    try {
        const { shop, destination, items } = req.body;
        
        if (!shop) {
            return res.status(400).json({ error: 'Shop domain required' });
        }

        // Create a mock XML request
        const mockXml = `<?xml version="1.0" encoding="UTF-8"?>
<rate_request>
    <destination>
        <country>${destination?.country || 'AU'}</country>
        <postal_code>${destination?.postal_code || '2600'}</postal_code>
        <province>${destination?.province || 'ACT'}</province>
        <address1>${destination?.address1 || 'Test Address'}</address1>
    </destination>
    <items>
        ${(items || []).map(item => `
        <item>
            <product_id>${item.product_id || item.variant_id}</product_id>
            <quantity>${item.quantity || 1}</quantity>
        </item>`).join('')}
    </items>
</rate_request>`;

        // Make internal request to carrier service endpoint
        const testReq = {
            query: { shop },
            body: mockXml,
            headers: {}
        };

        logger.info('🧪 Testing carrier service with mock data');
        logger.info(`Mock XML: ${mockXml}`);

        res.json({
            success: true,
            message: 'Test request created. Check server logs for carrier service processing.',
            mockXml
        });

    } catch (error) {
        logger.error('Test carrier service error:', error);
        res.status(500).json({ 
            error: 'Failed to test carrier service', 
            details: error.message 
        });
    }
});

/**
 * GET /api/shipping/list-carrier-services
 * List all carrier services registered with Shopify (for debugging)
 */
router.get('/list-carrier-services', async (req, res) => {
    try {
        const { shop } = req.query;
        
        if (!shop) {
            return res.status(400).json({ error: 'Shop domain required' });
        }

        const shopData = await Shop.findOne({ domain: shop });
        if (!shopData || !shopData.accessToken) {
            return res.status(401).json({ error: 'Shop not authenticated' });
        }

        const shopify = shopifyApi({
            apiKey: process.env.SHOPIFY_API_KEY,
            apiSecretKey: process.env.SHOPIFY_API_SECRET,
            scopes: process.env.SHOPIFY_SCOPES?.split(',') || [],
            hostName: process.env.SHOPIFY_APP_URL || 'http://localhost:3001',
            apiVersion: ApiVersion.April23,
        });

        const session = {
            shop: shop,
            accessToken: shopData.accessToken,
        };

        const client = new shopify.clients.Rest({ session });
        
        const response = await client.get({ path: 'carrier_services' });
        const carrierServices = response.body.carrier_services || [];
        
        res.json({
            success: true,
            count: carrierServices.length,
            carrierServices: carrierServices,
            buckyDropFound: carrierServices.some(cs => 
                cs.name === 'BuckyDrop Shipping' || 
                cs.callback_url?.includes('buckydrop')
            )
        });

    } catch (error) {
        logger.error('List carrier services error:', error);
        res.status(500).json({ 
            error: 'Failed to list carrier services', 
            details: error.message 
        });
    }
});

// ---------------------------------------------------------------------------
// Country coverage sweep
//
// Walks every country the shop sells to, asks our own carrier service for a
// quote, and for anything that comes back empty re-tests it directly against
// BuckyDrop under alternative country-name spellings. That separates "we are
// sending a name BuckyDrop does not recognise" (a bug we can fix, as with
// Singapore) from "BuckyDrop genuinely does not ship there" (expected).
// ---------------------------------------------------------------------------

let coverageRun = null; // { startedAt, finishedAt, total, done, results: [], running }

// Postcode/province fixtures for destinations where a plausible address helps.
// Anything not listed is tested with an empty postcode, which BuckyDrop accepts.
const COVERAGE_FIXTURES = {
    AU: { postcode: '3195', province: 'VIC' }, US: { postcode: '10001', province: 'NY' },
    GB: { postcode: 'SW1A 1AA' }, NZ: { postcode: '1010', province: 'AUK' },
    CA: { postcode: 'M5V 2T6', province: 'ON' }, SG: { postcode: '018956' },
    DE: { postcode: '10115' }, FR: { postcode: '75001' }, IT: { postcode: '00118' },
    ES: { postcode: '28001' }, NL: { postcode: '1011' }, BE: { postcode: '1000' },
    IE: { postcode: 'D01 F5P2' }, SE: { postcode: '111 20' }, NO: { postcode: '0150' },
    DK: { postcode: '1050' }, FI: { postcode: '00100' }, PL: { postcode: '00-001' },
    AT: { postcode: '1010' }, CH: { postcode: '8001' }, PT: { postcode: '1100-148' },
    JP: { postcode: '100-0001' }, KR: { postcode: '04524' }, CN: { postcode: '100000' },
    HK: { postcode: '999077' }, TW: { postcode: '100' }, MY: { postcode: '50000' },
    TH: { postcode: '10100' }, ID: { postcode: '10110' }, PH: { postcode: '1000' },
    VN: { postcode: '100000' }, IN: { postcode: '110001' }, AE: { postcode: '00000' },
    SA: { postcode: '11564' }, ZA: { postcode: '2000' }, BR: { postcode: '01310-100' },
    MX: { postcode: '06000' }, AR: { postcode: 'C1001' }, CL: { postcode: '8320000' },
    IL: { postcode: '6100000' }, TR: { postcode: '34010' }, RU: { postcode: '101000' },
    GR: { postcode: '10431' }, CZ: { postcode: '110 00' }, HU: { postcode: '1011' },
    RO: { postcode: '010011' }, UA: { postcode: '01001' }
};

/**
 * Candidate country-name spellings to try against BuckyDrop when our normal
 * name yields nothing. Ordered cheapest-to-weirdest.
 */
function countryNameCandidates(name, code) {
    const out = [name, name.toUpperCase(), code];
    // Common alternate forms BuckyDrop is known to use
    const alt = {
        US: ['USA', 'UNITED STATES'], GB: ['UNITED KINGDOM', 'UK', 'Great Britain'],
        KR: ['SOUTH KOREA', 'KOREA'], RU: ['RUSSIA', 'RUSSIAN FEDERATION'],
        VN: ['VIETNAM', 'VIET NAM'], TW: ['TAIWAN', 'TAIWAN, CHINA'],
        HK: ['HONG KONG', 'HONGKONG'], MO: ['MACAO', 'MACAU'],
        CZ: ['CZECH REPUBLIC', 'CZECHIA'], AE: ['UNITED ARAB EMIRATES', 'UAE']
    };
    if (alt[code]) out.push(...alt[code]);
    return [...new Set(out.filter(Boolean))];
}

/**
 * POST /api/shipping/coverage-run
 * Kick off the sweep in the background. Returns immediately.
 */
router.post('/coverage-run', express.json(), async (req, res) => {
    const shop = (req.body && req.body.shop) || req.query.shop;
    if (!shop) return res.status(400).json({ error: 'shop is required' });

    if (coverageRun && coverageRun.running) {
        return res.json({ success: true, message: 'Sweep already running', status: coverageSummary() });
    }

    const shopData = await Shop.findOne({ domain: shop });
    if (!shopData || !shopData.accessToken) {
        return res.status(404).json({ error: `No stored access token for ${shop}` });
    }

    const zonesResp = await fetch(`https://${shop}/admin/api/2024-01/shipping_zones.json`, {
        headers: { 'X-Shopify-Access-Token': shopData.accessToken }
    });
    const zonesData = await zonesResp.json();
    const countries = new Map();
    for (const zone of zonesData.shipping_zones || []) {
        for (const c of zone.countries || []) countries.set(c.code, c.name);
    }
    const list = [...countries.entries()].map(([code, name]) => ({ code, name })).sort((a, b) => a.code.localeCompare(b.code));

    coverageRun = {
        shop,
        startedAt: new Date().toISOString(),
        finishedAt: null,
        running: true,
        total: list.length,
        done: 0,
        results: []
    };

    res.json({ success: true, message: `Sweep started for ${list.length} countries`, total: list.length });

    // Run after responding - this takes many minutes.
    runCoverageSweep(shop, list).catch(err => {
        logger.error('Coverage sweep failed:', err);
        if (coverageRun) { coverageRun.running = false; coverageRun.error = err.message; }
    });
});

async function runCoverageSweep(shop, list) {
    const { getCountryMapping } = require('../utils/countryMapping');
    const port = process.env.PORT || 3001;
    const selfUrl = `http://127.0.0.1:${port}/api/shipping/carrier-service?shop=${encodeURIComponent(shop)}`;

    const buckyConfig = {
        APPCODE: process.env.BUCKY_DROP_APPCODE || 'ae75dfea63cc39f6efe052af4a8b9dea',
        APPSECRET: process.env.BUCKY_DROP_APPSECRET || '8d8e3c046d6bf420b5999899786d8481',
        DOMAIN: 'https://bdopenapi.buckydrop.com',
        API_PATH: 'api/rest/v2/adapt/adaptation/logistics/channel-carriage-list'
    };
    const bucky = new BuckyDropService(buckyConfig);

    for (const country of list) {
        const fixture = COVERAGE_FIXTURES[country.code] || {};
        const entry = { code: country.code, name: country.name, rates: 0, status: 'unknown', detail: null, workingName: null };

        try {
            const quote = await axios.post(selfUrl, {
                rate: {
                    origin: { country: 'CN', postal_code: '518000' },
                    destination: {
                        country: country.code,
                        country_code: country.code,
                        postal_code: fixture.postcode || '',
                        province: fixture.province || ''
                    },
                    items: [{
                        name: 'Coverage probe',
                        product_id: 9138638192940,
                        variant_id: 9138638192940,
                        quantity: 1,
                        grams: 550,
                        price: 2105,
                        requires_shipping: true
                    }],
                    currency: 'USD'
                }
            }, { timeout: 90000 , headers: { 'X-SPM-Source': 'coverage' } });

            entry.rates = (quote.data && quote.data.rates ? quote.data.rates.length : 0);
            entry.status = entry.rates > 0 ? 'ok' : 'empty';
        } catch (err) {
            entry.status = 'error';
            entry.detail = err.message;
        }

        // Anything empty: ask BuckyDrop directly under alternative names, to tell
        // a name-matching bug apart from a country they simply do not serve.
        if (entry.status === 'empty') {
            const mapping = getCountryMapping(country.code) || { name: country.name };
            const tried = [];
            for (const candidate of countryNameCandidates(mapping.name || country.name, country.code)) {
                try {
                    const resp = await bucky.fetchShippingRates({
                        lang: 'en',
                        country: candidate,
                        countryCode: country.code,
                        detailAddress: '',
                        postCode: fixture.postcode || '',
                        productList: [{ length: 95.5, width: 95.5, height: 95.5, weight: 0.55, count: 1, categoryCode: 'other' }],
                        orderBy: 'price',
                        orderType: 'asc'
                    });
                    const n = ((resp && resp.data && resp.data.records) || []).length;
                    tried.push({ name: candidate, records: n });
                    if (n > 0) { entry.workingName = candidate; break; }
                } catch (e) {
                    tried.push({ name: candidate, error: String(e.message).slice(0, 60) });
                }
                await new Promise(r => setTimeout(r, 200));
            }
            entry.detail = tried;
            entry.status = entry.workingName ? 'fixable' : 'unserved';
        }

        coverageRun.results.push(entry);
        coverageRun.done++;
        logger.info(`🌍 Coverage ${coverageRun.done}/${coverageRun.total}: ${country.code} ${entry.status} (${entry.rates} rates)`);
    }

    coverageRun.running = false;
    coverageRun.finishedAt = new Date().toISOString();
    logger.info(`🌍 Coverage sweep complete: ${coverageRun.total} countries`);
}

function coverageSummary() {
    if (!coverageRun) return null;
    const counts = { ok: 0, fixable: 0, unserved: 0, error: 0 };
    for (const r of coverageRun.results) counts[r.status] = (counts[r.status] || 0) + 1;
    return {
        running: coverageRun.running,
        startedAt: coverageRun.startedAt,
        finishedAt: coverageRun.finishedAt,
        total: coverageRun.total,
        done: coverageRun.done,
        counts
    };
}

/**
 * GET /api/shipping/coverage-status
 * Progress and results so far. Safe to poll.
 */
router.get('/coverage-status', (req, res) => {
    if (!coverageRun) return res.json({ success: true, started: false });
    res.json({
        success: true,
        started: true,
        summary: coverageSummary(),
        results: coverageRun.results
    });
});

/**
 * POST /api/shipping/prewarm
 * Called from the storefront (cart or product page) to fetch a real quote
 * early, so the cache is warm by the time the customer reaches checkout.
 *
 * Responds immediately - the caller never waits on BuckyDrop. This makes a
 * genuine live call, so nothing here affects price accuracy; it only moves
 * the latency off the checkout path.
 *
 * Body: { shop, country, items: [{ product_id, variant_id, quantity, grams }] }
 */
router.post('/prewarm', express.json(), async (req, res) => {
    try {
        const { shop, country, items } = req.body || {};
        if (!shop || !country || !Array.isArray(items) || items.length === 0) {
            return res.status(400).json({ error: 'shop, country and items are required' });
        }

        // Answer straight away; warming happens behind the response.
        res.json({ success: true, warming: true, country: String(country).toUpperCase() });

        const port = process.env.PORT || 3001;
        const selfUrl = `http://127.0.0.1:${port}/api/shipping/carrier-service?shop=${encodeURIComponent(shop)}`;

        axios.post(selfUrl, {
            rate: {
                origin: { country: 'CN', postal_code: '518000' },
                destination: {
                    country: String(country).toUpperCase(),
                    country_code: String(country).toUpperCase(),
                    postal_code: '',
                    province: ''
                },
                items: items.map(i => ({
                    name: i.name || 'prewarm',
                    product_id: i.product_id,
                    variant_id: i.variant_id || i.product_id,
                    quantity: i.quantity || 1,
                    grams: i.grams || 0,
                    price: i.price || 0,
                    requires_shipping: true
                })),
                currency: 'USD'
            }
        }, { timeout: 90000 , headers: { 'X-SPM-Source': 'prewarm' } })
            .then(() => logger.info(`🔥 Prewarmed rates for ${shop} → ${country}`))
            .catch(err => logger.warn(`Prewarm failed for ${country} (harmless): ${err.message}`));
    } catch (error) {
        logger.error('prewarm error:', error);
        if (!res.headersSent) res.status(500).json({ error: 'Prewarm failed' });
    }
});

/**
 * POST /api/shipping/estimate
 * Shipping calculator on the product page (Michael, 2026-10-05). Runs the SAME checkout quote (carrier-service),
 * so the product page and checkout always agree, then converts CNY to USD at the day's ECB rate
 * (Shopify converts at its own rate at checkout, so the page calls these estimates).
 * Body: { country, postal_code, product_id, variant_id, quantity, grams }  (postcode matters: remote areas cost more)
 */
let fxCache = { rate: null, ts: 0 };
async function cnyToUsd() {
    if (fxCache.rate && Date.now() - fxCache.ts < 12 * 3600 * 1000) return fxCache.rate;
    try {
        const r = await axios.get('https://api.frankfurter.app/latest?from=CNY&to=USD', { timeout: 8000 });
        const rate = r.data && r.data.rates && r.data.rates.USD;
        if (rate) fxCache = { rate, ts: Date.now() };
    } catch (e) {
        logger.warn(`FX fetch failed, using last known rate: ${e.message}`);
    }
    return fxCache.rate || 0.14;
}
// Michael, 1 Dec 2026: a UAE crawler ran the product page calculator on 11,000+ products in 4 days (12,073 of
// 12,205 estimates). Cap estimates per IP: a shopper checks a handful of products, a crawler checks thousands.
const ESTIMATE_IP_MAX = 30, ESTIMATE_IP_WINDOW_MS = 60 * 60 * 1000;
const estimateHits = new Map();   // ip -> [timestamps]
const BOT_UA = /bot|crawl|spider|slurp|headless|lighthouse|python|curl|wget|scrapy|httpclient|java\/|go-http/i;
function estimateAllowed(req) {
    const ua = String(req.headers['user-agent'] || '');
    if (!ua || BOT_UA.test(ua)) return false;
    const ip = String(req.headers['x-forwarded-for'] || req.ip || '').split(',')[0].trim() || 'unknown';
    const now = Date.now();
    const list = (estimateHits.get(ip) || []).filter(t => now - t < ESTIMATE_IP_WINDOW_MS);
    if (list.length >= ESTIMATE_IP_MAX) { estimateHits.set(ip, list); return false; }
    list.push(now); estimateHits.set(ip, list);
    if (estimateHits.size > 20000) estimateHits.clear();
    return true;
}
router.post('/estimate', express.json(), async (req, res) => {
    if (!estimateAllowed(req)) return res.status(429).json({ error: 'Too many shipping estimates. Ask us for a quote.' });
    try {
        const { country, product_id, variant_id, quantity, grams, postal_code } = req.body || {};
        const pc = String(postal_code || '').trim().slice(0, 12);
        const cc = String(country || '').toUpperCase();
        if (!/^[A-Z]{2}$/.test(cc) || !product_id) return res.status(400).json({ error: 'country and product_id are required' });
        const qty = Math.min(Math.max(parseInt(quantity, 10) || 1, 1), 500);
        const port = process.env.PORT || 3001;
        const shop = 'spare-part-mart.myshopify.com';
        const r = await axios.post(`http://127.0.0.1:${port}/api/shipping/carrier-service?shop=${shop}`, {
            rate: {
                origin: { country: 'CN', postal_code: '518000' },
                destination: { country: cc, country_code: cc, postal_code: pc, province: '' },
                items: [{ name: 'estimate', product_id, variant_id: variant_id || product_id, quantity: qty,
                          grams: parseInt(grams, 10) || 0, price: 0, requires_shipping: true }],
                currency: 'USD'
            }
        }, { timeout: 60000 , headers: { 'X-SPM-Source': 'pdp' } });
        const fx = await cnyToUsd();
        const rates = ((r.data && r.data.rates) || []).map(x => {
            const amount = parseInt(x.total_price, 10) / 100;
            const usd = x.currency === 'USD' ? amount : amount * fx;
            // note: the duties line from checkout (Michael, 1 Dec 2026), so the product page says the same thing
            const note = (String(x.description || '').match(/Import taxes and duties (included|excluded)\./) || [''])[0];
            return { name: x.service_name, usd: Math.round(usd * 100) / 100, min_date: String(x.min_delivery_date || '').slice(0, 10), max_date: String(x.max_delivery_date || '').slice(0, 10), note };
        }).sort((a, b) => a.usd - b.usd);
        res.set('Cache-Control', 'no-store');
        res.json({ country: cc, postal_code: pc, quantity: qty, rates, fx_cny_usd: fx });
    } catch (error) {
        logger.error('estimate error:', error.message);
        res.status(502).json({ error: 'Could not get shipping rates right now' });
    }
});

/**
 * GET /api/shipping/quote-log?since=<ISO>&limit=<n>
 * Logged shipping quotes for the SPM desk (/shipping-quotes). Oldest first from `since`.
 * Private: needs the same X-Quotes-Token as /api/quotes.
 */
router.get('/quote-log', async (req, res) => {
    try {
        const want = process.env.QUOTES_TOKEN;
        const got = req.get('X-Quotes-Token') || '';
        if (!want || got !== want) return res.status(401).json({ error: 'token required' });
        const ShippingQuoteLog = require('../models/ShippingQuoteLog');
        const since = new Date(req.query.since || 0);
        const limit = Math.min(Math.max(parseInt(req.query.limit, 10) || 500, 1), 2000);
        const rows = await ShippingQuoteLog.find({ at: { $gt: isNaN(since) ? new Date(0) : since } })
            .sort({ at: 1 }).limit(limit).lean();
        res.set('Cache-Control', 'no-store');
        res.json({ quotes: rows, count: rows.length });
    } catch (error) {
        logger.error('quote-log error:', error.message);
        res.status(500).json({ error: 'quote log unavailable' });
    }
});

/**
 * GET /api/shipping/cache-stats
 * Visibility into how well the rate cache is working.
 */
router.get('/cache-stats', (req, res) => {
    const now = Date.now();
    const entries = [...rateCache.entries()].map(([key, v]) => ({
        key,
        ageSeconds: Math.round((now - v.storedAt) / 1000),
        expiresInSeconds: Math.round((v.expires - now) / 1000),
        routes: v.result && v.result.allRoutes ? v.result.allRoutes.length : 0
    }));
    res.json({
        success: true,
        rateCache: { size: rateCache.size, ttlMinutes: RATE_CACHE_TTL_MS / 60000, entries: entries.slice(0, 50) },
        metafieldCache: { size: metafieldCache.size, ttlMinutes: METAFIELD_CACHE_TTL_MS / 60000 },
        lastGoodRates: { size: lastGoodRates.size, ttlMinutes: LAST_GOOD_TTL_MS / 60000, keys: [...lastGoodRates.keys()].slice(0, 50) }
    });
});

/**
 * GET /api/shipping/shipping-countries?shop=...
 * Read-only: the country codes this shop actually ships to, taken from its
 * delivery profile zones. Used to scope country coverage testing.
 */
router.get('/shipping-countries', async (req, res) => {
    try {
        const { shop } = req.query;
        if (!shop) return res.status(400).json({ error: 'shop is required' });

        const shopData = await Shop.findOne({ domain: shop });
        if (!shopData || !shopData.accessToken) {
            return res.status(404).json({ error: `No stored access token for ${shop}` });
        }

        const response = await fetch(`https://${shop}/admin/api/2024-01/shipping_zones.json`, {
            headers: { 'X-Shopify-Access-Token': shopData.accessToken }
        });

        if (!response.ok) {
            return res.status(502).json({ error: `Shopify returned ${response.status}` });
        }

        const data = await response.json();
        const countries = new Map();
        for (const zone of data.shipping_zones || []) {
            for (const c of zone.countries || []) {
                countries.set(c.code, {
                    code: c.code,
                    name: c.name,
                    zone: zone.name,
                    provinces: (c.provinces || []).slice(0, 3).map(p => ({ code: p.code, name: p.name }))
                });
            }
        }

        const list = [...countries.values()].sort((a, b) => a.code.localeCompare(b.code));
        res.json({
            success: true,
            zoneCount: (data.shipping_zones || []).length,
            zones: (data.shipping_zones || []).map(z => ({ name: z.name, countryCount: (z.countries || []).length })),
            countryCount: list.length,
            countries: list
        });
    } catch (error) {
        logger.error('shipping-countries error:', error);
        res.status(500).json({ error: 'Failed to read shipping zones', details: error.message });
    }
});

/**
 * GET /api/shipping/weight-audit?shop=...&maxPages=20&cursor=...
 * Read-only survey comparing each product's variant weight against its
 * custom.weight_raw_kg_ metafield, to size up how much of the catalogue
 * would quote on a bad weight. Diagnostic only.
 */
router.get('/weight-audit', async (req, res) => {
    try {
        const { shop, cursor } = req.query;
        const maxPages = Math.min(parseInt(req.query.maxPages, 10) || 10, 80);
        if (!shop) return res.status(400).json({ error: 'shop is required' });

        const shopData = await Shop.findOne({ domain: shop });
        if (!shopData || !shopData.accessToken) {
            return res.status(404).json({ error: `No stored access token for ${shop}` });
        }

        const query = `
            query auditWeights($cursor: String) {
                products(first: 50, after: $cursor) {
                    pageInfo { hasNextPage endCursor }
                    edges {
                        node {
                            id
                            title
                            metafield(namespace: "custom", key: "weight_raw_kg_") { value }
                            variants(first: 1) {
                                edges { node { sku inventoryItem { measurement { weight { value unit } } } } }
                            }
                        }
                    }
                }
            }
        `;

        const stats = {
            scanned: 0,
            metafieldPresent: 0,
            metafieldUsable: 0,
            metafieldMissingOrUnusable: 0,
            variantMissing: 0,
            agree: 0,
            disagree: 0
        };
        const worst = [];
        let next = cursor || null;
        let pages = 0;

        while (pages < maxPages) {
            const response = await fetch(`https://${shop}/admin/api/2024-01/graphql.json`, {
                method: 'POST',
                headers: {
                    'Content-Type': 'application/json',
                    'X-Shopify-Access-Token': shopData.accessToken
                },
                body: JSON.stringify({ query, variables: { cursor: next } })
            });

            const result = await response.json();
            if (result.errors) {
                return res.status(502).json({ error: 'Shopify GraphQL error', details: result.errors, statsSoFar: stats });
            }

            const products = result.data.products;
            for (const edge of products.edges) {
                const node = edge.node;
                stats.scanned++;

                const metaRaw = node.metafield ? node.metafield.value : null;
                const metaKg = weightKgFromMetafields(
                    metaRaw === null ? [] : [{ namespace: 'custom', key: 'weight_raw_kg_', value: metaRaw }]
                );
                if (metaRaw !== null) stats.metafieldPresent++;
                if (metaKg !== null) stats.metafieldUsable++;
                else stats.metafieldMissingOrUnusable++;

                const v = node.variants.edges[0] && node.variants.edges[0].node;
                const w = v && v.inventoryItem && v.inventoryItem.measurement && v.inventoryItem.measurement.weight;
                let variantKg = w ? Number(w.value) : 0;
                if (w && w.unit === 'GRAMS') variantKg = variantKg / 1000;
                else if (w && w.unit === 'POUNDS') variantKg = variantKg * 0.453592;
                else if (w && w.unit === 'OUNCES') variantKg = variantKg * 0.0283495;
                if (!variantKg) stats.variantMissing++;

                if (metaKg !== null && variantKg > 0) {
                    const ratio = variantKg / metaKg;
                    if (ratio > 1.2 || ratio < 0.8) {
                        stats.disagree++;
                        worst.push({
                            sku: v ? v.sku : null,
                            title: (node.title || '').slice(0, 60),
                            metafieldKg: metaKg,
                            variantKg: Number(variantKg.toFixed(3)),
                            ratio: Number(ratio.toFixed(1))
                        });
                    } else {
                        stats.agree++;
                    }
                }
            }

            pages++;
            if (!products.pageInfo.hasNextPage) { next = null; break; }
            next = products.pageInfo.endCursor;
        }

        worst.sort((a, b) => b.ratio - a.ratio);

        res.json({
            success: true,
            stats,
            pagesScanned: pages,
            nextCursor: next,
            worstOffenders: worst.slice(0, 25)
        });
    } catch (error) {
        logger.error('weight-audit error:', error);
        res.status(500).json({ error: 'Audit failed', details: error.message });
    }
});

/**
 * GET /api/shipping/product-metafields?shop=...&productId=...
 * Read-only: dump a product's live Shopify metafields plus its variant weights,
 * so weight sources can be compared side by side. Diagnostic only.
 */
router.get('/product-metafields', async (req, res) => {
    try {
        const { shop, productId } = req.query;
        if (!shop || !productId) {
            return res.status(400).json({ error: 'shop and productId are required' });
        }

        const shopData = await Shop.findOne({ domain: shop });
        if (!shopData || !shopData.accessToken) {
            return res.status(404).json({ error: `No stored access token for ${shop}` });
        }

        const gid = String(productId).startsWith('gid://')
            ? productId
            : `gid://shopify/Product/${productId}`;

        const query = `
            query productWeights($id: ID!) {
                product(id: $id) {
                    id
                    title
                    metafields(first: 100) {
                        edges { node { namespace key value type } }
                    }
                    variants(first: 10) {
                        edges { node { id sku inventoryItem { measurement { weight { value unit } } } } }
                    }
                }
            }
        `;

        const response = await fetch(`https://${shop}/admin/api/2024-01/graphql.json`, {
            method: 'POST',
            headers: {
                'Content-Type': 'application/json',
                'X-Shopify-Access-Token': shopData.accessToken
            },
            body: JSON.stringify({ query, variables: { id: gid } })
        });

        const result = await response.json();
        if (result.errors) {
            return res.status(502).json({ error: 'Shopify GraphQL error', details: result.errors });
        }

        const product = result.data && result.data.product;
        if (!product) {
            return res.status(404).json({ error: `Product ${productId} not found` });
        }

        const metafields = product.metafields.edges.map(e => ({
            namespace: e.node.namespace,
            key: e.node.key,
            value: e.node.value,
            type: e.node.type
        }));

        res.json({
            success: true,
            title: product.title,
            variants: product.variants.edges.map(e => ({
                id: e.node.id,
                sku: e.node.sku,
                weight: e.node.inventoryItem?.measurement?.weight || null
            })),
            weightLikeMetafields: metafields.filter(m => /weight|mass/i.test(m.key)),
            metafieldCount: metafields.length,
            metafields
        });
    } catch (error) {
        logger.error('product-metafields error:', error);
        res.status(500).json({ error: 'Failed to read metafields', details: error.message });
    }
});

/**
 * GET /api/shipping/option-settings?shop=...
 * Current manual exclusions and auto-filter state for a shop.
 */
router.get('/option-settings', async (req, res) => {
    try {
        const shop = req.query.shop;
        if (!shop) {
            return res.status(400).json({ error: 'Shop domain required' });
        }

        const settings = await ShippingOptionSettings.forShop(shop);
        res.json({
            success: true,
            shop: shop,
            disabledServices: settings.disabledServices || [],
            forcedServices: settings.forcedServices || [],
            autoFiltersEnabled: settings.autoFiltersEnabled !== false,
            volumetricGuard: settings.volumetricGuard === true,
            volumetricGuardRatio: Number(settings.volumetricGuardRatio) || 0.95
        });
    } catch (error) {
        logger.error('Get option settings error:', error);
        res.status(500).json({ error: 'Failed to load settings', details: error.message });
    }
});

/**
 * POST /api/shipping/option-settings
 * Save which services are hidden, and whether the automatic rules run.
 * Body: { shop, disabledServices: [String], autoFiltersEnabled: Boolean }
 */
router.post('/option-settings', express.json(), async (req, res) => {
    try {
        const { shop, disabledServices, forcedServices, autoFiltersEnabled,
                volumetricGuard, volumetricGuardRatio } = req.body;
        if (!shop) {
            return res.status(400).json({ error: 'Shop domain required' });
        }

        const clean = list => Array.isArray(list)
            ? [...new Set(list.map(s => String(s).trim().toUpperCase()).filter(Boolean))]
            : [];

        const cleanedDisabled = clean(disabledServices);
        // A service cannot be both hidden and force-shown; hiding wins.
        const cleanedForced = clean(forcedServices).filter(term => !cleanedDisabled.includes(term));

        const saved = await ShippingOptionSettings.findOneAndUpdate(
            { shop },
            {
                shop,
                disabledServices: cleanedDisabled,
                forcedServices: cleanedForced,
                autoFiltersEnabled: autoFiltersEnabled !== false,
                volumetricGuard: volumetricGuard === true,
                volumetricGuardRatio: Number(volumetricGuardRatio) > 0 ? Number(volumetricGuardRatio) : 0.95,
                updatedAt: new Date()
            },
            { upsert: true, new: true, setDefaultsOnInsert: true }
        ).lean();

        // Drop the cached copy so the change is live at checkout immediately
        // rather than after the TTL expires.
        invalidateSettingsCache(shop);

        logger.info(`💾 Shipping option settings saved for ${shop}: ${cleanedDisabled.length} disabled, ${cleanedForced.length} forced, autoFilters=${saved.autoFiltersEnabled}`);

        res.json({
            success: true,
            disabledServices: saved.disabledServices,
            forcedServices: saved.forcedServices,
            autoFiltersEnabled: saved.autoFiltersEnabled,
            volumetricGuard: saved.volumetricGuard === true,
            volumetricGuardRatio: saved.volumetricGuardRatio
        });
    } catch (error) {
        logger.error('Save option settings error:', error);
        res.status(500).json({ error: 'Failed to save settings', details: error.message });
    }
});

/**
 * GET /api/shipping/options-analysis?country=US
 * The last filtering pass: every raw BuckyDrop route and why it was hidden.
 * Omit `country` to get every destination seen since the last restart.
 */
router.get('/options-analysis', (req, res) => {
    const country = req.query.country;

    if (country) {
        const analysis = lastFilterAnalysis[country.toUpperCase()];
        if (!analysis) {
            return res.json({
                success: false,
                message: `No rate request seen for ${country.toUpperCase()} yet. Run a probe first.`
            });
        }
        return res.json({ success: true, analysis });
    }

    res.json({
        success: true,
        countries: Object.keys(lastFilterAnalysis),
        analyses: lastFilterAnalysis
    });
});

/**
 * POST /api/shipping/probe
 * Fire a real rate request at our own carrier service so the admin page can
 * refresh the analysis on demand, without waiting for a live checkout.
 * Body: { shop, country, postalCode, province, grams }
 */
router.post('/probe', express.json(), async (req, res) => {
    try {
        const { shop, country = 'AU', postalCode = '3195', province = 'VIC', grams = 500, items } = req.body;
        if (!shop) {
            return res.status(400).json({ error: 'Shop domain required' });
        }

        const port = process.env.PORT || 3001;
        const selfUrl = `http://127.0.0.1:${port}/api/shipping/carrier-service?shop=${encodeURIComponent(shop)}`;

        logger.info(`🔎 Probing rates for ${shop} → ${country}`);

        await axios.post(selfUrl, {
            rate: {
                origin: { country: 'CN', postal_code: '518000' },
                destination: {
                    country: country.toUpperCase(),
                    country_code: country.toUpperCase(),
                    postal_code: postalCode,
                    province: province
                },
                // Real cart lines (product_id, variant_id, quantity) are priced exactly
                // as checkout prices them, with each part's own weight and box size from
                // its metafields. Without them the probe is one item of `grams`, which
                // the proforma used to send for every order (board, 13 Oct 2026).
                items: (Array.isArray(items) && items.length) ? items.map(it => ({
                    name: it.name || it.sku || 'Item',
                    quantity: Math.max(1, parseInt(it.quantity, 10) || 1),
                    grams: Number(it.grams) || 0,
                    price: Number(it.price) || 2500,
                    requires_shipping: true,
                    sku: it.sku || '',
                    product_id: it.product_id ? Number(it.product_id) : undefined,
                    variant_id: it.variant_id ? Number(it.variant_id) : undefined
                })) : [{
                    name: 'Probe item',
                    quantity: 1,
                    grams: Number(grams) || 500,
                    price: 2500,
                    requires_shipping: true,
                    sku: 'ADMIN-PROBE'
                }],
                currency: 'AUD'
            }
        }, { timeout: 60000 , headers: { 'X-SPM-Source': 'desk' } });

        const analysis = lastFilterAnalysis[country.toUpperCase()];
        if (!analysis) {
            return res.json({
                success: false,
                message: 'Probe completed but returned no routes. BuckyDrop may not ship to this destination.'
            });
        }

        res.json({ success: true, analysis });
    } catch (error) {
        logger.error('Probe error:', error);
        res.status(500).json({ error: 'Probe failed', details: error.message });
    }
});

/**
 * GET /api/shipping/last-request-details
 * Get details of the last carrier service request (for debugging)
 */
router.get('/debug-full', async (req, res) => {
    const appUrl = process.env.SHOPIFY_APP_URL || 'http://localhost:3001';
    const isRailway = appUrl.includes('railway.app') || appUrl.includes('up.railway.app');
    
    res.json({
        success: true,
        timestamp: new Date().toISOString(),
        version: '2026-01-31-v2',
        serverInfo: {
            serverType: isRailway ? 'RAILWAY' : 'LOCAL',
            appUrl: appUrl,
            nodeEnv: process.env.NODE_ENV || 'development'
        },
        lastRequest: lastRequestDetails || null,
        recentRequests: recentRequests.slice(-5),
        processingLogs: detailedProcessingLogs.slice(-500), // Last 500 logs for detailed debugging
        processingLogsCount: detailedProcessingLogs.length, // Debug: show count
        processingLogsType: typeof detailedProcessingLogs, // Debug: show type
        systemInfo: {
            nodeVersion: process.version,
            platform: process.platform,
            memoryUsage: process.memoryUsage(),
            uptime: process.uptime()
        },
        message: lastRequestDetails ? 'Last request details found' : 'No requests yet. Make a checkout request to see details here.'
    });
});

router.get('/last-request-details', async (req, res) => {
    res.json({
        success: true,
        lastRequest: lastRequestDetails || null,
        recentRequests: recentRequests.slice(-5), // Last 5 requests
        totalRequests: recentRequests.length,
        message: lastRequestDetails ? 'Last request details found' : 'No requests yet. Make a checkout request to see details here.'
    });
});

/**
 * GET /api/shipping/carrier-service-status
 * Check if carrier service is registered
 */
router.get('/carrier-service-status', async (req, res) => {
    try {
        const { shop } = req.query;
        
        if (!shop) {
            return res.status(400).json({ error: 'Shop domain required' });
        }

        // Get access token - check environment variable first, then Shop model
        let accessToken = process.env.SHOPIFY_ACCESS_TOKEN;
        let shopData = await Shop.findOne({ domain: shop });
        
        if (!accessToken) {
            if (!shopData || !shopData.accessToken) {
                return res.json({ registered: false, error: 'Shop not authenticated' });
            }
            accessToken = shopData.accessToken;
        }

        // Try to verify with Shopify API
        try {
            const shopify = shopifyApi({
                apiKey: process.env.SHOPIFY_API_KEY,
                apiSecretKey: process.env.SHOPIFY_API_SECRET,
                scopes: process.env.SHOPIFY_SCOPES?.split(',') || [],
                hostName: process.env.SHOPIFY_APP_URL || 'http://localhost:3001',
                apiVersion: ApiVersion.April23,
            });

            const session = {
                shop: shop,
                accessToken: accessToken,
            };

            const client = new shopify.clients.Rest({ session });
            
            // List all carrier services
            const response = await client.get({ path: 'carrier_services' });
            const carrierServices = response.body.carrier_services || [];
            
            // Find BuckyDrop service
            const buckyDropService = carrierServices.find(cs => 
                cs.name === 'BuckyDrop Shipping' || 
                cs.callback_url?.includes('buckydrop') ||
                cs.id === shopData.carrierServiceId
            );

            if (buckyDropService) {
                // Update our database if ID changed
                if (shopData.carrierServiceId !== buckyDropService.id.toString()) {
                    shopData.carrierServiceId = buckyDropService.id.toString();
                    await shopData.save();
                }

                return res.json({
                    registered: true,
                    carrierServiceId: buckyDropService.id.toString(),
                    carrierService: buckyDropService,
                    format: buckyDropService.format || 'unknown', // Explicitly show format
                    allServices: carrierServices
                });
            } else {
                // Service not found in Shopify, clear our record
                if (shopData.carrierServiceId) {
                    shopData.carrierServiceId = null;
                    await shopData.save();
                }
                return res.json({
                    registered: false,
                    allServices: carrierServices,
                    message: 'BuckyDrop service not found in Shopify'
                });
            }
        } catch (apiError) {
            logger.error('Error checking carrier services with Shopify API:', apiError);
            
            // If we have a carrier service ID in database, assume it's registered
            // (User may have registered it manually in Shopify Admin)
            if (shopData.carrierServiceId) {
                logger.info(`Using carrier service ID from database: ${shopData.carrierServiceId}`);
                return res.json({
                    registered: true,
                    carrierServiceId: shopData.carrierServiceId,
                    message: 'Carrier service registered (using database ID)',
                    note: 'If this is incorrect, you may need to re-authenticate to approve shipping scopes'
                });
            }
            
            // Fall back to database check
            return res.json({
                registered: false,
                carrierServiceId: shopData.carrierServiceId || null,
                error: 'Could not verify with Shopify API',
                apiError: apiError.message,
                note: 'If carrier service is already registered, use: node set-carrier-id.js <id>'
            });
        }

    } catch (error) {
        logger.error('Check carrier service status error:', error);
        res.status(500).json({ 
            error: 'Failed to check carrier service status', 
            details: error.message 
        });
    }
});

/**
 * DELETE /api/shipping/unregister-carrier-service
 * Unregister the carrier service from Shopify
 */
router.delete('/unregister-carrier-service', async (req, res) => {
    try {
        const { shop } = req.query;
        
        if (!shop) {
            return res.status(400).json({ error: 'Shop domain required' });
        }

        // Get shop access token - check environment variable first, then Shop model
        let accessToken = process.env.SHOPIFY_ACCESS_TOKEN;
        let shopData = await Shop.findOne({ domain: shop });
        
        if (!accessToken) {
            if (!shopData || !shopData.accessToken) {
                return res.status(401).json({ error: 'Shop not authenticated' });
            }
            accessToken = shopData.accessToken;
        }

        if (shopData && !shopData.carrierServiceId) {
            return res.status(404).json({ error: 'Carrier service not registered' });
        }

        // Initialize Shopify API client
        const shopify = shopifyApi({
            apiKey: process.env.SHOPIFY_API_KEY,
            apiSecretKey: process.env.SHOPIFY_API_SECRET,
            scopes: process.env.SHOPIFY_SCOPES?.split(',') || [],
            hostName: process.env.SHOPIFY_APP_URL || 'http://localhost:3001',
            apiVersion: ApiVersion.April23,
        });

        const session = {
            shop: shop,
            accessToken: accessToken,
        };

        const client = new shopify.clients.Rest({ session });

        // Delete carrier service
        await client.delete({
            path: `carrier_services/${shopData.carrierServiceId}`,
        });

        logger.info(`✅ Carrier service unregistered for ${shop}`);

        // Remove carrier service ID from shop
        shopData.carrierServiceId = null;
        await shopData.save();

        res.json({
            success: true,
            message: 'Carrier service unregistered successfully'
        });

    } catch (error) {
        logger.error('Unregister carrier service error:', error);
        res.status(500).json({ 
            error: 'Failed to unregister carrier service', 
            details: error.message 
        });
    }
});

/**
 * GET /api/shipping/debug-rates
 * Debug endpoint to show all rates we're collecting (for testing)
 */
router.get('/debug-rates', async (req, res) => {
    try {
        const { shop } = req.query;
        const shopDomain = shop || process.env.SHOP_DOMAIN || 'app-test-1111231295.myshopify.com';
        
        // Get shop access token
        let accessToken = process.env.SHOPIFY_ACCESS_TOKEN;
        let shopData = await Shop.findOne({ domain: shopDomain });
        
        if (!accessToken && shopData && shopData.accessToken) {
            accessToken = shopData.accessToken;
        }
        
        if (!accessToken) {
            return res.status(401).json({ error: 'No access token found' });
        }
        
        // Get BuckyDrop config
        const buckyDropConfig = shopData?.buckyDropConfig || {
            apiKey: process.env.BUCKYDROP_API_KEY,
            apiSecret: process.env.BUCKYDROP_API_SECRET,
            warehouseId: process.env.BUCKYDROP_WAREHOUSE_ID
        };
        
        if (!buckyDropConfig.apiKey || !buckyDropConfig.apiSecret) {
            return res.status(400).json({ error: 'BuckyDrop config not found' });
        }
        
        // Test with a sample product (you can modify this)
        const testProductId = req.query.product_id || 'gid://shopify/Product/1234567890';
        const testCountry = req.query.country || 'AU';
        const testCurrency = req.query.currency || 'AUD';
        
        // Fetch product metafields
        const shopify = shopifyApi({
            apiKey: process.env.SHOPIFY_API_KEY,
            apiSecretKey: process.env.SHOPIFY_API_SECRET,
            scopes: process.env.SHOPIFY_SCOPES?.split(',') || [],
            hostName: process.env.SHOPIFY_APP_URL || 'http://localhost:3001',
            apiVersion: ApiVersion.January26,
        });
        
        const session = {
            shop: shopDomain,
            accessToken: accessToken,
        };
        
        const client = new shopify.clients.Rest({ session });
        
        // Get product metafields
        const productIdNum = testProductId.split('/').pop();
        const metafieldsResponse = await client.get({
            path: `products/${productIdNum}/metafields.json`,
        });
        
        const metafields = metafieldsResponse.body.metafields || [];
        
        // Create minimal product object
        const product = {
            title: `Test Product ${productIdNum}`,
            variants: [{
                weight: 0.5,
                weight_unit: 'kg'
            }]
        };
        
        // Calculate shipping - use same method as carrier-service endpoint
        const shippingService = new ShippingService(buckyDropConfig);
        const targetCountryObj = {
            name: testCountry === 'AU' ? 'Australia' : 'United States',
            code: testCountry,
            postcode: testCountry === 'AU' ? '3189' : '90210',
            province: testCountry === 'AU' ? 'Victoria' : 'California',
            provinceCode: testCountry === 'AU' ? 'VIC' : 'CA',
            address: 'Test Address'
        };
        
        const result = await shippingService.calculateProductShipping(
            product,
            metafields,
            targetCountryObj
        );
        
        // Format response
        const allRoutes = result.allRoutes || [];
        const formattedRates = allRoutes.map((route, index) => ({
            index: index + 1,
            service_name: route.serviceName || route.service_name || route.channelName || route.channel_name || 'Unknown',
            service_code: route.channelCode || route.channel_code || 'UNKNOWN',
            price_rmb: route.totalPrice || route.total_price || 0,
            price_usd: (parseFloat(route.totalPrice || route.total_price || 0) * (1 / 7.20)).toFixed(2),
            price_aud: (parseFloat(route.totalPrice || route.total_price || 0) * (1 / 7.20) * 1.5).toFixed(2),
            min_days: route.minTimeInTransit || route.min_time_in_transit || 'N/A',
            max_days: route.maxTimeInTransit || route.max_time_in_transit || 'N/A',
            available: route.available !== false,
            raw_route: route
        }));
        
        res.json({
            success: true,
            shop: shopDomain,
            test_product_id: testProductId,
            test_country: testCountry,
            test_currency: testCurrency,
            total_routes_found: allRoutes.length,
            routes: formattedRates,
            summary: {
                cheap_option: result.cheapOption ? {
                    name: result.cheapOption.serviceName || result.cheapOption.service_name,
                    price_rmb: result.cheapOption.totalPrice || result.cheapOption.total_price,
                } : null,
                express_option: result.expressOption ? {
                    name: result.expressOption.serviceName || result.expressOption.service_name,
                    price_rmb: result.expressOption.totalPrice || result.expressOption.total_price,
                } : null,
            }
        });
        
    } catch (error) {
        logger.error('Debug rates error:', error);
        res.status(500).json({ 
            error: 'Failed to get debug rates', 
            details: error.message,
            stack: error.stack
        });
    }
});

module.exports = router;
