#!/usr/bin/env node
/**
 * import-apply.mjs — step 4 of a product import: write the reviewed plan into the store, as DRAFTS.
 *
 *   node import-apply.mjs <site-url> --key-file <key file> [--plan product-import/plan.json] [--only <key,…>]
 *                         [--dry-run] [--publish | --photos-only]
 *
 *   --key-file  a file holding the store's API key (one line CL_API_KEY=…); or set CL_API_KEY. The key is
 *               REFUSED on the command line: it would stay in the shell's history and the conversation.
 *   --only      only these products (their plan keys, comma-separated) — for any run, --publish included.
 *   --dry-run   every check, every read, and the list of writes it WOULD make. Writes nothing.
 *   --publish   STATUS ONLY: publishes products this import already wrote, and sends each one's own current
 *               variations back (the shop's filter counts options on published products only, and publishing
 *               alone does not refresh it). It writes nothing else — a fix made in wp-admin during the draft
 *               review stays. A product of the merchant's own shop: its old link is then opened, as a shopper would.
 *   --photos-only  PHOTOS ONLY, for products this import already wrote — after the photos were made again (a new
 *               size or ratio, a photo kept or excluded). Each photo of the last import is swapped for its new
 *               version wherever the store uses it: the featured photo, the gallery (the store's order; photos the
 *               merchant added stay), a colour's photo switch, a photo swatch. Title, slug, prices, SKU, category,
 *               descriptions, status and combinations are not sent; the read-back checks they did not move. Only
 *               the plan's photo checks run (images, photos).
 *
 * It REFUSES, before the first write, while any of these holds (all are listed at once):
 *   rights    a product from a retailer's own store (not a supplier platform): own_shop is not answered, or it is
 *             somebody else's shop and lacks rights_confirmed: true
 *   price     a product or variant has no retail price, or a price is the source's own price, or at/below cost × fx
 *   copy      the title or description is missing or is the source's text as-is; no language set
 *             (own_shop: true — the merchant's own shop: its prices and texts pass as they are, in the same currency)
 *   images    an image is unreviewed, kept without alt text, over the size ceiling, or excluded without a reason;
 *             the same file is kept twice
 *   photos    the plan has no photo target, or a kept photo was not made at it by import-photos.mjs
 *   variants  an option is not mapped onto the store's variation library (nor dropped), or a split is unresolved;
 *             the store's type it would reuse is OPTIONAL (a shopper could order without choosing), or a type
 *             it would create has no error_msg
 *   door      the key lacks a scope it needs, a planned category does not exist, a slug belongs to another
 *             product, or a field this script sends is not in the store's own /openapi
 *
 * What it writes, per product: images (POST media, deduplicated — the files import-photos.mjs made), missing
 * categories, missing variation types (required, with the plan's error message) and options, the product
 * (created as a draft — or updated when record.json already has it), its variations and its priced combinations.
 * It never changes a variation type it did not create. record.json, beside the plan, is written after every product:
 * the source (platform + id + URL), the store's product id, each variant SKU and price, and every image with
 * its source and what was done to it. A re-run updates instead of duplicating, and an interrupted run resumes.
 *
 * Exit 0 = done (or dry run clean). Exit 1 = refused or failed (the reason is printed).
 */

import { readFileSync, writeFileSync, existsSync, statSync } from 'node:fs';
import { dirname, join, resolve, basename } from 'node:path';
import { createHash } from 'node:crypto';
import { clapi, storeAccess } from './lib/clapi.mjs';
import { checkPlan, pricesFor, productBody, variationsBody, storeVariants, activeIdx, targetOf, libraryIssues, boxRatio, photoLinks, asReplaceRow, galleryOrder, photoSwap, PHOTO_GATES, ownShop, slugOf, fileBase, nameLost, oldLink, oldShopLinks } from './lib/plan.mjs';
import { MAX_BYTES } from './lib/images.mjs';

const argv = process.argv.slice(2);
const flag = (n) => argv.includes(n);
const opt = (n) => { const i = argv.indexOf(n); return i !== -1 ? argv[i + 1] : null; };
const WITH_VALUE = ['--plan', '--key-file', '--only'];
const positional = argv.filter((a, i) => !a.startsWith('--') && !WITH_VALUE.includes(argv[i - 1]));
const PLAN = resolve(opt('--plan') || join('product-import', 'plan.json'));
const DIR = dirname(PLAN);
const DRY = flag('--dry-run');
const PUBLISH = flag('--publish');
const PHOTOS_ONLY = flag('--photos-only');
const ONLY = opt('--only') ? new Set(opt('--only').split(',').map((s) => s.trim()).filter(Boolean)) : null;
const USAGE = 'usage: node import-apply.mjs <site-url> --key-file <key file> [--plan product-import/plan.json] [--only <key,…>] [--dry-run] [--publish | --photos-only]';

const NEEDED = ['products', 'media', 'categories', 'global_variations', 'product_variations', 'product_variants'];
const sha = (b) => createHash('sha256').update(b).digest('hex');
const short = (s) => createHash('sha1').update(s).digest('hex').slice(0, 12);
const headerSafe = (s) => (/^[\x21-\x7e]+$/.test(s) ? s : short(s)); // a request header takes no Arabic letter
const say = (s = '') => console.log(s);
const fileBytes = (f) => { try { return statSync(join(DIR, f)).size; } catch { return null; } };

async function main() {
  const access = storeAccess({ positional, keyFile: opt('--key-file'), readFile: (f) => readFileSync(f, 'utf8') });
  if (access.error) { console.error(`✗ ${access.error}\n${USAGE}`); return 1; }
  if (PUBLISH && PHOTOS_ONLY) { console.error(`✗ --publish and --photos-only are two different runs — run them one after the other\n${USAGE}`); return 1; }
  if (!existsSync(PLAN)) { console.error(`✗ no plan at ${PLAN} — run import-fetch.mjs first`); return 1; }
  const fullPlan = JSON.parse(readFileSync(PLAN, 'utf8'));
  if (ONLY) {
    const unknown = [...ONLY].filter((k) => !(fullPlan.products || []).some((p) => p.key === k));
    if (unknown.length) { console.error(`✗ --only: no product ${unknown.join(', ')} in the plan — its keys are: ${(fullPlan.products || []).map((p) => p.key).join(', ')}`); return 1; }
  }
  // the products this run acts on; the plan file itself is never rewritten here
  const plan = { ...fullPlan, products: (fullPlan.products || []).filter((p) => !ONLY || ONLY.has(p.key)) };
  const sources = {};
  for (const p of plan.products) {
    const f = join(DIR, p.source_file || `source/${p.key}.json`);
    if (existsSync(f)) sources[p.key] = JSON.parse(readFileSync(f, 'utf8'));
  }
  const recordPath = join(DIR, 'record.json');
  const record = existsSync(recordPath) ? JSON.parse(readFileSync(recordPath, 'utf8'))
    : { kind: 'import-record/1', site: null, products: {}, media: {} };
  const saveRecord = () => { if (!DRY) writeFileSync(recordPath, JSON.stringify(record, null, 2) + '\n'); };
  const api = clapi(access.site, access.key);
  const site = api.base.replace(/\/wp-json.*$/, '');
  record.site = record.site || site;
  if (record.site !== site) { console.error(`✗ record.json belongs to ${record.site}, not this store — use a separate import folder per store`); return 1; }
  if (PUBLISH) return publishOnly(api, plan, sources, record, saveRecord, site);

  // ── 1. the plan's own gates — no network ──
  const errors = checkPlan(plan, sources, { fileBytes, maxBytes: MAX_BYTES, uploaded: (h) => Boolean(record.media?.[h]) });
  if (PHOTOS_ONLY) return photosOnly(api, plan, sources, record, saveRecord, errors);

  // ── 2. the store's gates — reads only ──
  const path = {};
  const catExists = {};
  const warnings = [];
  const found = { links: null }; // the store's link words, for products of the merchant's own shop
  const activePlan = { ...plan, products: plan.products.filter((p) => !p.skip) };
  try {
    await storeGates(api, activePlan, sources, record, path, catExists, errors, warnings, found);
  } catch (e) {
    errors.push({ key: null, gate: 'door', message: `${e.message} — the store's own checks could not run` });
  }
  for (const w of warnings) say(`  ! ${w}`);
  if (warnings.length) say();
  if (errors.length) {
    say(`import-apply: REFUSED — ${errors.length} thing(s) to fix before anything is written:\n`);
    for (const e of errors) say(`  ✗ [${e.gate}]${e.key ? ` ${e.key}` : ''}: ${e.message}`);
    return 1;
  }
  // media the products used before this run — to name the ones a re-import leaves unused (never deleted)
  const usedBefore = mediaInUse(record);
  const totals = { created: 0, updated: 0, skipped: 0, photosUploaded: 0, photosReused: 0, kept: 0, candidates: 0, categories: 0, types: 0, options: 0, combinations: 0, readBackFailed: 0 };

  // ── 3. the writes ──
  say(`import-apply ${DRY ? '(DRY RUN — nothing is written)' : ''} → ${record.site}\n`);
  const gvCache = {};
  for (const p of plan.products) {
    if (p.skip) {
      totals.skipped++;
      const was = record.products[p.key]?.product_id;
      say(`• [${p.key}] skipped — ${p.skip_reason}${was ? ` (product ${was}, imported before, stays in the store as it is: set it to draft or delete it in wp-admin if it must go)` : ''}`);
      continue;
    }
    const src = sources[p.key];
    const rec = record.products[p.key] || { source: { platform: src.platform, product_id: src.pid, product_sku: src.product_sku, url: src.url, route: src.route }, images: [] };
    const prices = pricesFor(p, src, plan.pricing || {});
    say(`• ${p.copy.title}  [${p.key}]`);

    const { kept, mediaFor, mediaUrl, already, entries } = await uploadKept(api, path, p, src, record, totals);
    // the product's photos are exactly these now; a photo it had before and no longer has is named below
    const replaced = (rec.images || []).filter((x) => x.media_id && !entries.some((e) => e.sha256 === x.sha256)).length;
    rec.images = entries;
    say(`    images: ${kept.length} kept (${already} already in the store's library)${replaced ? `; replaces ${replaced} photo(s) of the last import, which stay in the library` : ''}`);
    say(`    photos: ${photoLine(kept)}`);

    // categories — created once: a later product naming the same one reuses it. An image is one of this
    // product's kept photos (its upload is reused); a description is plain text (the store strips other tags).
    for (const c of p.category?.create || []) {
      if (catExists[c.slug]) continue;
      const img = c.image ? mediaFor[c.image] : null;
      say(`    category: create "${c.name}" (${c.slug})${c.description ? ', with a description' : ''}${img ? `, image ${basename(c.image)}` : ''}`);
      if (ownShop(p, src) && nameLost(c.slug)) say(`    ! category link: ${nameLost(c.slug)}`);
      if (!DRY) {
        await api.post(path.categories, { name: c.name, slug: c.slug, ...(c.parent_slug ? { parent_slug: c.parent_slug } : {}),
          ...(c.description ? { description: String(c.description) } : {}), ...(Number.isInteger(img) ? { img_id: img } : {}) }, `import-cat-${headerSafe(c.slug)}`);
      }
      catExists[c.slug] = true;
      totals.categories++;
    }

    // the variation library — only for the options that stay
    const optionIds = {}; // optionIndex -> Map(source_value -> global option id)
    const gvIds = {};
    for (const oi of activeIdx(p)) {
      const o = p.options[oi];
      const g = o.global_variation;
      let gv = gvCache[g.slug];
      if (!gv) {
        const found = await api.get(path.global_variations, { slug: g.slug });
        gv = Array.isArray(found) && found[0] ? found[0] : null;
        if (gv && !gv.options) gv = await api.get(`${path.global_variations}/${gv.id}`);
        if (!gv) {
          // created REQUIRED, with the message a shopper reads when they order without choosing
          say(`    variation type: create "${g.title_in_product}" (${g.slug}, ${g.type}, required — "${g.error_msg}")`);
          gv = DRY ? { id: `(new ${g.slug})`, options: [] }
            : await api.post(path.global_variations, { slug: g.slug, title_in_product: g.title_in_product, type: g.type, is_required: 'yes', error_msg: String(g.error_msg).trim() }, `import-gv-${g.slug}`);
          gv.options = gv.options || [];
          totals.types++;
        }
        gvCache[g.slug] = gv;
      }
      gvIds[oi] = gv.id;
      const ids = new Map();
      for (const v of o.values.filter((x) => x.include !== false)) {
        const title = String(v.title).trim();
        let found = gv.options.find((x) => String(x.title).trim().toLowerCase() === title.toLowerCase());
        if (!found) {
          say(`    option: add "${title}" to ${g.slug}`);
          totals.options++;
          if (DRY) { found = { id: `(new ${title})`, title }; gv.options.push(found); }
          else {
            const after = await api.post(`${path.global_variations}/${gv.id}/options`, { title, ...(v.color_code ? { color_code: v.color_code } : {}) }, `import-gvo-${g.slug}-${short(title)}`);
            gv.options = after.options || gv.options;
            found = gv.options.find((x) => String(x.title).trim().toLowerCase() === title.toLowerCase());
            if (!found) throw new Error(`the store did not return option "${title}" after adding it to ${g.slug}`);
          }
        } else if (g.type === 'colorbox' && v.color_code && found.color_code && String(found.color_code).toLowerCase() !== String(v.color_code).toLowerCase()) {
          // reused from the store's library: this product shows its own colour (sent with its variations)
          say(`    option: reuse "${title}" — on this product ${v.color_code} (the store's "${title}" is ${found.color_code})`);
        }
        ids.set(v.source_value, found.id);
      }
      optionIds[oi] = ids;
    }

    // the product. The gallery is EVERY kept photo, the featured one first: the product page shows the gallery
    // only (the featured image is for listings and cards), and a colour's photo switch can only jump to a photo
    // that is in the gallery — measured: a swatch pointing at the featured image did nothing.
    const galleryFiles = [p.featured, ...kept.map((i) => i.file).filter((f) => f !== p.featured)].filter(Boolean);
    const body = productBody(p, src, { prices, featuredId: mediaFor[p.featured], galleryIds: galleryFiles.map((f) => mediaFor[f]), create: !rec.product_id });
    if (rec.product_id) {
      totals.updated++;
      say(`    product: update ${rec.product_id} — ${body.slug}, ${priceLine(prices)} (its status does not change)`);
      if (!DRY) {
        try { await api.patch(`${path.products}/${rec.product_id}`, body); }
        catch (e) {
          if (e.status === 404) throw new Error(`product ${rec.product_id} (from record.json) no longer exists in the store — remove "${p.key}" from record.json to create it again`);
          throw e;
        }
      }
    } else {
      totals.created++;
      say(`    product: create draft — ${body.slug}, ${priceLine(prices)}`);
      if (!DRY) {
        const row = await api.post(path.products, body, `import-product-${p.key}-${short(JSON.stringify(body))}`);
        rec.product_id = row.id;
        rec.slug = body.slug;
        rec.status = 'draft';
        record.products[p.key] = rec;
        saveRecord(); // the product exists now: a failure below must not lose its id
      }
    }
    if (ownShop(p, src)) for (const line of ownShopLines(p, src, prices, found.links)) say(`    ${line}`);
    const productId = rec.product_id ?? '(new)';

    // its variations and priced combinations
    const active = activeIdx(p);
    let chosen = [];
    if (active.length) {
      const media = Object.fromEntries(Object.keys(mediaFor).map((f) => [f, { id: mediaFor[f], url: mediaUrl[f] }]));
      const variations = variationsBody(p, productId, { gvIds, optionIds, media });
      const byVid = new Map((prices.variants || []).map((v) => [v.vid, v]));
      chosen = storeVariants(p);
      const variants = {
        product_id: productId,
        variants: chosen.map((v) => {
          const pr = byVid.get(v.vid);
          return { option_ids: active.map((oi) => optionIds[oi].get(v.source_values[oi])),
            ...(pr?.combination_price != null ? { price: pr.combination_price } : {}),
            ...(v.sku ? { sku: v.sku } : {}) };
        }),
      };
      totals.combinations += variants.variants.length;
      say(`    variations: ${active.map((oi) => `${p.options[oi].global_variation.slug} × ${p.options[oi].values.filter((x) => x.include !== false).length}`).join(', ')}; ${variants.variants.length} combination(s)`);
      for (const o of p.options.filter((x) => x.drop && x.values.length > 1)) say(`    dropped "${o.source_name}": the store sells "${o.keep_value}" only`);
      // every combination with the SKU the supplier is ordered by and the source's cost behind its price — a wrong
      // pick (the wrong set, a dearer variant) shows here before anything is written
      if (DRY) {
        const costOf = new Map(src.variants.map((v) => [v.vid, v.price]));
        for (const v of chosen) {
          const label = active.map((oi) => p.options[oi].values.find((x) => x.source_value === v.source_values[oi])?.title || v.source_values[oi]).join(' / ');
          say(`      ${label}  ·  SKU ${v.sku || '—'}  ·  source ${costOf.get(v.vid) ?? '?'} ${src.price?.currency || ''}  ·  sells at ${byVid.get(v.vid)?.pays ?? prices.sale_price ?? prices.regular_price}`);
        }
      }
      // which photo each value of the photo option switches to — the ones the tool linked are for a person to check
      for (const l of photoLinks(p)) {
        if (!l.image) say(`    ! ${l.option} "${l.title || l.value}" has no photo of its own: picking it keeps the photo on show`);
        else if (l.how === 'inferred') say(`    ${l.option} "${l.title || l.value}" → ${basename(l.image.file)} (linked by the tool — check it on the kept sheet)`);
      }
      if (!DRY) {
        await api.post(path.product_variations, variations);
        await api.post(path.product_variants, variants);
        rec.variations_body = variations;
        rec.variants = chosen.map((v) => ({ vid: v.vid, sku: v.sku, values: active.map((oi) => v.source_values[oi]), pays: byVid.get(v.vid)?.pays ?? null }));
      }
    }

    // read it back: what the store now holds, and where to look at it
    if (!DRY) {
      const back = await api.get(`${path.products}/${productId}`);
      const gallery = Array.isArray(back.gallery_image_ids) ? back.gallery_image_ids.map(String) : [];
      const sent = (body.gallery_image_ids || []).map(String);
      const combos = active.length ? await api.get(path.product_variants, { product_id: productId }) : [];
      const problems = [];
      // the store answers sale_price 0 for "no sale" (measured on dev1)
      const saleBack = Number(back.sale_price) > 0 ? Number(back.sale_price) : null;
      const saleSent = body.sale_price != null ? Number(body.sale_price) : null;
      if (Number(back.regular_price) !== Number(body.regular_price)) problems.push(`price ${back.regular_price}, sent ${body.regular_price}`);
      if (saleBack !== saleSent) problems.push(`sale price ${saleBack ?? 'none'}, sent ${saleSent ?? 'none'}`);
      if (gallery.join() !== sent.join()) problems.push(`gallery ${gallery.length} photo(s), sent ${sent.length}`);
      if (active.length && (Array.isArray(combos) ? combos.length : 0) !== chosen.length) problems.push(`${Array.isArray(combos) ? combos.length : '?'} combination(s), sent ${chosen.length}`);
      if (back.slug && keptName(back.slug) !== keptName(body.slug) && !nameLost(body.slug)) problems.push(`slug "${keptName(back.slug)}", sent "${body.slug}"`);
      if (problems.length) totals.readBackFailed++;
      say(`    read back: ${back.status}, ${saleBack != null ? `${saleBack} (was ${back.regular_price})` : back.regular_price}, ${gallery.length} photo(s)${active.length ? `, ${chosen.length} combination(s)` : ''} ${problems.length ? `✗ ${problems.join('; ')}` : '✓'}`);
      say(`    look at it: ${back.url || `${site}/?post_type=product&p=${productId}&preview=true`}${back.url ? '' : '  (a draft: open it signed in to the store\'s admin)'}`);
      rec.status = back.status || rec.status;
    }
    rec.updated_at = new Date().toISOString();
    if (!DRY) { record.products[p.key] = rec; saveRecord(); }
  }

  // An old link is an address on the old shop's DOMAIN: the same path opens here only for a visitor who reaches this store.
  const oldHosts = new Set(activePlan.products.filter((p) => ownShop(p, sources[p.key])).map((p) => { try { return new URL(sources[p.key].url).host; } catch { return null; } }).filter((h) => h && h !== new URL(site).host));
  for (const h of oldHosts) say(`\nold links reach this store only once ${h} points to it: the merchant moves that domain here${/\.myshopify\.com$/i.test(h) ? ' — a myshopify.com address stays with Shopify, so this is about the domain their customers know' : ''}.`);
  say(`\n${DRY ? 'DRY RUN — would write' : 'Written'}: ${totals.created} product(s) created as drafts, ${totals.updated} updated (status unchanged), ${totals.skipped} skipped · photos: ${totals.kept} kept of ${totals.candidates} candidates, ${totals.photosUploaded} ${DRY ? 'to upload' : 'uploaded'}, ${totals.photosReused} already in the store · ${totals.categories} categor${totals.categories === 1 ? 'y' : 'ies'}, ${totals.types} variation type(s) and ${totals.options} option(s) created · ${totals.combinations} combination(s)`);
  if (DRY) { say('DRY RUN: all checks pass; a real run would make exactly the writes above.'); return 0; }
  say(`record.json: ${recordPath}`);
  if (totals.readBackFailed) say(`✗ ${totals.readBackFailed} product(s) read back different from what was sent — see "read back" above.`);
  const inUse = mediaInUse(record);
  const unused = [...usedBefore].filter((id) => !inUse.has(id));
  if (unused.length) say(`${unused.length} photo(s) these products used before are no longer in them (media ids ${unused.join(', ')}). The import deletes nothing: remove them in the store's media library if nothing else uses them.`);
  if (totals.created) say(`The ${totals.created} new product(s) are DRAFTS: look at each one (links above), then publish them with --publish${ONLY ? '' : ' (add --only <key,…> for some of them)'}.`);
  return totals.readBackFailed ? 1 : 0;
}

/**
 * --publish: STATUS ONLY. Publishes the products this import already wrote (record.json), and sends each one's own
 * CURRENT variations back as they are — the shop's filter counts options only on published products and publishing
 * alone does not refresh it. Nothing else is written, so a fix the merchant made in wp-admin during the draft review
 * stays (before, --publish re-applied the whole plan over it).
 */
async function publishOnly(api, plan, sources, record, saveRecord, site) {
  const me = await api.get('me');
  const res = me.resources || {};
  const path = {};
  const missing = [];
  for (const slug of ['products', 'product_variations']) {
    if (!(res[slug]?.scopes || []).includes('write')) missing.push(slug);
    path[slug] = String(res[slug]?.path || slug.replace(/^product_/, 'product/'));
  }
  if (missing.length) { say(`import-apply --publish: REFUSED — this key cannot write ${missing.join(' + ')}`); return 1; }
  say(`import-apply --publish ${DRY ? '(DRY RUN — nothing is written) ' : ''}→ ${record.site} — status only: nothing else is written\n`);
  const notYet = [];
  let published = 0;
  for (const p of plan.products) {
    if (p.skip) { say(`• [${p.key}] skipped — ${p.skip_reason}`); continue; }
    const rec = record.products[p.key];
    if (!rec?.product_id) { notYet.push(p.key); continue; }
    say(`• ${p.copy?.title || p.key}  [${p.key}] → product ${rec.product_id}`);
    if (DRY) { published++; continue; }
    await api.patch(`${path.products}/${rec.product_id}`, { status: 'publish' });
    const current = await api.get(path.product_variations, { product_id: rec.product_id });
    const rows = Array.isArray(current) ? current : current?.items || [];
    if (rows.length) await api.post(path.product_variations, { product_id: rec.product_id, variations: rows.map(asReplaceRow) });
    const back = await api.get(`${path.products}/${rec.product_id}`);
    rec.status = back.status;
    rec.published_at = new Date().toISOString();
    record.products[p.key] = rec;
    saveRecord();
    published++;
    say(`    ${back.status === 'publish' ? '✓ published' : `✗ the store says "${back.status}"`}${rows.length ? ', its own variations sent back for the shop filter' : ''}: ${back.url || `${site}/?post_type=product&p=${rec.product_id}`}`);
    const old = sources[p.key] && ownShop(p, sources[p.key]) && back.url ? oldLink(p, sources[p.key], null) : null;
    if (old) say(`    ${await visitOldLink(site, old.path, back.url)}`);
  }
  if (notYet.length) say(`\nNot imported yet (run without --publish first): ${notYet.join(', ')}`);
  say(`\n${DRY ? 'DRY RUN — would publish' : 'Published'}: ${published} product(s).`);
  return notYet.length ? 1 : 0;
}

/** A slug as the store keeps it, readable and comparable: decoded, small letters, one hyphen in a row. */
const keptName = (s) => { let t = String(s); try { t = decodeURIComponent(t); } catch { /* not encoded */ } return t.toLowerCase().replace(/-+/g, '-').replace(/^-|-$/g, ''); };

/**
 * What the run says about a product of the merchant's own shop: whether its old link will open here, and a crossed-out
 * price of the old shop that this plan does not carry over. Named, never refused: the merchant decides both.
 */
function ownShopLines(p, src, prices, links) {
  const lines = [];
  const old = oldLink(p, src, links);
  if (old) {
    lines.push(old.opens ? `old link: ${old.path} → opens here, once published`
      : old.opens === false ? `! old link: ${old.path} will NOT open here: ${old.why.join('; ')}`
        : `old link: ${old.path} — not checked: this key cannot read the store's link words (store_settings); open it after --publish`);
  }
  const inside = oldShopLinks(p, src);
  if (inside.length) lines.push(`! links in the text into the old shop: ${inside.join(', ')} — make each one a link of this store, or take it out`);
  const byVid = new Map(src.variants.map((v) => [v.vid, v]));
  const sold = (p.options.length ? storeVariants(p) : p.variants).map((v) => byVid.get(v.vid)).filter(Boolean);
  const was = sold.map((v) => v.compare_at).filter((x) => x != null);
  const saving = prices.sale_price != null ? prices.regular_price - prices.sale_price : 0;
  const range = was.length ? (Math.min(...was) === Math.max(...was) ? `${was[0]}` : `${Math.min(...was)} to ${Math.max(...was)}, by variant,`) : null;
  if (range && !saving) lines.push(`! crossed-out price: ${range} on the old shop, none here — set price.compare_at if the merchant keeps it`);
  else if (range) {
    const pays = new Map((prices.variants || []).map((v) => [v.vid, v.pays]));
    const off = sold.filter((v) => Math.abs((pays.get(v.vid) ?? prices.sale_price) - v.price) < 0.005 && Math.abs((v.compare_at ?? v.price) - v.price - saving) > 0.005);
    if (off.length) lines.push(`! crossed-out price: ${range} on the old shop; this store takes ONE saving (${Math.round(saving * 100) / 100}) off every variant, so ${off.length} of ${sold.length} variant(s) show another one`);
  }
  return lines;
}

/** Open a product's old address on the store, as a shopper who kept the link would, and say where it leads. */
async function visitOldLink(site, path, url) {
  const name = (u) => { try { return decodeURIComponent(u.pathname).replace(/\/+$/, ''); } catch { return u.pathname; } };
  try {
    const r = await fetch(site + encodeURI(path), { headers: { Accept: 'text/html', 'User-Agent': 'Mozilla/5.0 (compatible; codbrand-tools product import)' }, signal: AbortSignal.timeout(30000) });
    await r.body?.cancel();
    const at = new URL(r.url);
    if (at.host !== new URL(site).host) return `old link ${path} — not checked: the visit was sent to ${at.host}`;
    if (r.ok && name(at) === name(new URL(url))) return `✓ old link ${path} opens this product`;
    if (r.ok) return `✗ old link ${path} opens another page here: ${name(at) || '/'}`;
    if (r.status === 404 || r.status === 410) return `✗ old link ${path} does not open (HTTP ${r.status}) — the dry run says why`;
    return `old link ${path} — not checked: the store answered HTTP ${r.status}`;
  } catch (e) { return `old link ${path} — not checked: ${e.message}`; }
}

/**
 * A product's kept photos into the store: the files import-photos.mjs made (one format, ratio and size; the plan's
 * gates refused any kept photo without one), deduplicated by hash. A file already in the store (record.json, by its
 * hash) is not read again, so a re-run does not need images/ for photos uploaded before.
 */
async function uploadKept(api, path, p, src, record, totals) {
  const kept = p.images.filter((i) => i.decision === 'keep');
  totals.kept += kept.length;
  totals.candidates += p.images.filter((i) => i.file).length;
  const mediaFor = {};   // file -> media id
  const mediaUrl = {};   // file -> media URL (a photo swatch is drawn from its URL, not its id)
  let already = 0;
  const entries = [];
  for (const [n, img] of kept.entries()) {
    const known = img.final.sha256 && record.media[img.final.sha256];
    const bytes = known ? null : readFileSync(join(DIR, img.final.file));
    const hash = known ? img.final.sha256 : sha(bytes);
    let m = record.media[hash];
    if (m) { already++; totals.photosReused++; }
    if (!m && !DRY) {
      const body = { filename: `${fileBase(p, src)}-${String(n + 1).padStart(2, '0')}.jpg`, data_base64: bytes.toString('base64'), alt: img.alt, title: img.alt };
      const row = await api.post(path.media, body, `import-media-${hash.slice(0, 32)}`);
      m = record.media[hash] = { id: row.id, url: row.url };
      totals.photosUploaded++;
    } else if (!m) totals.photosUploaded++;
    mediaFor[img.file] = m?.id ?? `(new ${basename(img.file)})`;
    mediaUrl[img.file] = m?.url ?? null;
    entries.push({ file: img.file, uploaded: img.final.file, sha256: hash, media_id: m?.id ?? null, url: m?.url ?? null,
      source: { platform: src.platform, product_id: src.pid, values: img.values || [], original_url: img.source_url,
        ...(img.original_url ? { larger_original_url: img.original_url } : {}) },
      shrink: img.shrink, made: { target: img.final.target, changes: img.final.changes, edge: img.final.edge } });
  }
  return { kept, mediaFor, mediaUrl, already, entries };
}

// What a photos-only run sends, per door — checked against the store's /openapi like a full run's SENDS.
const PHOTO_SENDS = [
  ['post', 'products', ['featured_image_id', 'gallery_image_ids']],
  ['post', 'media', ['filename', 'data_base64', 'alt', 'title']],
  ['post', 'product_variations', ['product_id', 'variations']],
];
// The product fields a photos-only run may change; every other field the store returns must read back as before
// (`variations` is compared on its own, photo ids aside).
const PHOTO_FIELDS = ['featured_image_id', 'gallery_image_ids', 'image', 'variations'];
// A product's variations as the store keeps them, photo ids included: what must read back as sent.
const variationsKey = (rows) => JSON.stringify((rows || []).map((r) => [r.global_variation_id, r.is_active === 'no' ? 'no' : 'yes',
  (r.options || []).map((o) => [o.global_option_id, o.title || null, o.color_code || null, Number(o.gallery_img_id) || 0, Number(o.img_id) || 0])]));

/**
 * --photos-only: PHOTOS ONLY, for products this import already wrote (record.json). Uploads the kept photos not in
 * the store yet, then swaps each photo of the last import for its new version wherever the store uses it (photoSwap):
 * the featured photo, the gallery, a colour's photo switch, a photo swatch. It writes the product's featured photo
 * and gallery, and its variations only when a colour's photo id changed (sent back as the store has them, photo ids
 * swapped). Title, slug, prices, SKU, category, descriptions, status and combinations are never sent; the read-back
 * checks every one of them is as it was before the run. Only the plan's photo checks run.
 */
async function photosOnly(api, plan, sources, record, saveRecord, planErrors) {
  const errors = planErrors.filter((e) => PHOTO_GATES.includes(e.gate));
  const path = {};
  const now = {};       // key -> the product and its variations as the store has them now
  let res = {};
  try {
    res = (await api.get('me')).resources || {};
    for (const slug of ['products', 'media', 'product_variations']) {
      const missing = ['read', 'write'].filter((s) => !(res[slug]?.scopes || []).includes(s));
      if (missing.length) errors.push({ key: null, gate: 'door', message: `this key cannot ${missing.join(' + ')} "${slug}" — ${whoGives(res[slug], missing)}` });
      path[slug] = String(res[slug]?.path || slug.replace(/^product_/, 'product/'));
    }
    if (!errors.some((e) => e.gate === 'door')) {
      errors.push(...(await openapiCheck(api, path, PHOTO_SENDS)));
      for (const p of plan.products.filter((x) => !x.skip)) {
        const id = record.products[p.key]?.product_id;
        if (!id) { errors.push({ key: p.key, gate: 'plan', message: 'not imported yet — --photos-only changes the photos of products this import already wrote: run without it first' }); continue; }
        try {
          const product = await api.get(`${path.products}/${id}`);
          const v = await api.get(path.product_variations, { product_id: id });
          now[p.key] = { product, rows: Array.isArray(v) ? v : v?.items || [] };
        } catch (e) {
          if (e.status !== 404) throw e;
          errors.push({ key: p.key, gate: 'door', message: `product ${id} (from record.json) is no longer in the store — remove "${p.key}" from record.json and run without --photos-only to create it again` });
        }
      }
    }
  } catch (e) {
    errors.push({ key: null, gate: 'door', message: `${e.message} — the store's own checks could not run` });
  }
  if (errors.length) {
    say(`import-apply --photos-only: REFUSED — ${errors.length} thing(s) to fix before anything is written:\n`);
    for (const e of errors) say(`  ✗ [${e.gate}]${e.key ? ` ${e.key}` : ''}: ${e.message}`);
    return 1;
  }

  const usedBefore = mediaInUse(record);
  const totals = { products: 0, skipped: 0, kept: 0, candidates: 0, photosUploaded: 0, photosReused: 0, links: 0, readBackFailed: 0 };
  const optionName = optionNamer(api, res);
  say(`import-apply --photos-only ${DRY ? '(DRY RUN — nothing is written) ' : ''}→ ${record.site} — the photos only\n`);
  for (const p of plan.products) {
    if (p.skip) { totals.skipped++; say(`• [${p.key}] skipped — ${p.skip_reason}`); continue; }
    const rec = record.products[p.key];
    const { product, rows } = now[p.key];
    say(`• ${product.title}  [${p.key}] → product ${rec.product_id}`);
    const up = await uploadKept(api, path, p, sources[p.key], record, totals);
    const after = galleryOrder(p).map((i) => ({ file: i.file, media_id: up.mediaFor[i.file], url: up.mediaUrl[i.file] }));
    const s = photoSwap({ product, rows, before: rec.images || [], after, featuredFile: p.featured });
    const featuredWas = Number(product.featured_image_id) || 0;
    say(`    photos: ${up.kept.length} kept (${up.already} already in the store's library) — ${photoLine(up.kept)}`);
    say(`    gallery: ${(product.gallery_image_ids || []).length} → ${s.gallery.length} photo(s), in the store's order${s.added.length ? `; added at the end: ${s.added.map((f) => basename(f)).join(', ')}` : ''}${s.removed.length ? `; ${s.removed.length} no longer kept, taken out` : ''}${s.productChanged ? '' : ' — nothing to change'}`);
    if (s.featured !== featuredWas) say(`    featured photo: ${featuredWas || 'none'} → ${s.featured}`);
    if (s.rowsChanged) say(`    colour photos: ${s.swapped} link(s) moved to the new photos — the variations go back as the store has them, only these photo ids changed (the store then resets this product's own per-option "extra fee" and "stock", which it keeps but neither charges nor enforces)`);
    for (const d of s.dead) {
      say(`    ! ${await optionName(d.global_variation_id, d.global_option_id, d.title)} still points at photo ${d.media_id}, no longer kept: ${d.field === 'img_id' ? 'its swatch keeps showing that photo' : 'it leaves the gallery, so picking it no longer changes the photo'} — keep that photo, or link another in wp-admin`);
    }
    say('    not sent: title, slug, prices, SKU, category, descriptions, status, combinations');
    totals.products++;
    totals.links += s.swapped;
    if (DRY) continue;

    if (s.productChanged) await api.patch(`${path.products}/${rec.product_id}`, { featured_image_id: s.featured, gallery_image_ids: s.gallery });
    if (s.rowsChanged) await api.post(path.product_variations, { product_id: rec.product_id, variations: s.rows });
    rec.images = up.entries;
    rec.photos_updated_at = new Date().toISOString();
    record.products[p.key] = rec;
    saveRecord();

    // read back: the photos as sent, and every other field exactly as it was before the run
    const back = await api.get(`${path.products}/${rec.product_id}`);
    const v = await api.get(path.product_variations, { product_id: rec.product_id });
    const problems = [];
    if ((back.gallery_image_ids || []).map(Number).join() !== s.gallery.map(Number).join()) problems.push(`gallery ${(back.gallery_image_ids || []).length} photo(s), sent ${s.gallery.length}`);
    if (Number(back.featured_image_id) !== Number(s.featured)) problems.push(`featured photo ${back.featured_image_id}, sent ${s.featured}`);
    if (variationsKey(Array.isArray(v) ? v : v?.items) !== variationsKey(s.rows)) problems.push('the variations read back differently from the store\'s own with the photo ids swapped');
    const moved = Object.keys(product).filter((k) => !PHOTO_FIELDS.includes(k) && JSON.stringify(back[k]) !== JSON.stringify(product[k]));
    if (moved.length) problems.push(`changed though not sent: ${moved.join(', ')}`);
    if (problems.length) totals.readBackFailed++;
    say(`    read back: ${problems.length ? `✗ ${problems.join('; ')}` : `${(back.gallery_image_ids || []).length} photo(s) ✓, variations ✓, every other field as before the run ✓ (title "${back.title}")`}`);
    say(`    look at it: ${back.url || `${record.site}/?post_type=product&p=${rec.product_id}&preview=true`}`);
  }

  say(`\n${DRY ? 'DRY RUN — would write' : 'Written'}: the photos of ${totals.products} product(s)${totals.skipped ? `, ${totals.skipped} skipped` : ''} · photos: ${totals.kept} kept of ${totals.candidates} candidates, ${totals.photosUploaded} ${DRY ? 'to upload' : 'uploaded'}, ${totals.photosReused} already in the store · ${totals.links} colour link(s) moved · nothing else`);
  if (DRY) { say('DRY RUN: all checks pass; a real run would make exactly the writes above.'); return 0; }
  say(`record.json: ${join(DIR, 'record.json')}`);
  if (totals.readBackFailed) say(`✗ ${totals.readBackFailed} product(s) read back different from what was sent — see "read back" above.`);
  const inUse = mediaInUse(record);
  const unused = [...usedBefore].filter((id) => !inUse.has(id));
  if (unused.length) say(`${unused.length} photo(s) these products used before are no longer in them (media ids ${unused.join(', ')}). The import deletes nothing: remove them in the store's media library if nothing else uses them.`);
  return totals.readBackFailed ? 1 : 0;
}

/** A variation option's name for a message: its own title, else the store's library title, else its id. */
function optionNamer(api, res) {
  const cache = {};
  return async (gvId, goId, own) => {
    if (own) return `"${own}"`;
    try {
      cache[gvId] = cache[gvId] || await api.get(`${String(res.global_variations?.path || 'global_variations')}/${gvId}`);
      const o = (cache[gvId].options || []).find((x) => Number(x.id) === Number(goId));
      if (o?.title) return `${cache[gvId].title_in_product || 'option'} "${o.title}"`;
    } catch { /* a key without the library: the id names it */ }
    return `option ${goId}`;
  };
}

const priceLine = (pr) => pr.sale_price != null ? `${pr.sale_price} (was ${pr.regular_price})` : `${pr.regular_price}`;

/** Every store media id record.json says a product of this import uses. */
const mediaInUse = (record) => new Set(Object.values(record.products || {}).flatMap((r) => (r.images || []).map((i) => i.media_id)).filter((id) => id != null));

/** What the photos step did to a product's kept photos, in one line. */
function photoLine(kept) {
  const f = kept.map((i) => i.final);
  const t = f[0] ? `${f[0].to.width}×${f[0].to.height}` : '?';
  const n = (test) => f.filter(test).length;
  const parts = [
    [n((x) => x.changes.some((c) => c.startsWith('converted'))), 'converted to jpeg'],
    [n((x) => x.changes.some((c) => c.startsWith('enlarged'))), 'enlarged'],
    [n((x) => x.changes.some((c) => c.startsWith('reduced'))), 'reduced'],
    [n((x) => x.edge === 'plain'), 'padded on a plain edge'],
    [n((x) => x.edge === 'scene'), 'padded on a scene — look at them'],
  ].filter(([k]) => k).map(([k, what]) => `${k} ${what}`);
  return `${f.length} → jpeg ${t}${parts.length ? ` (${parts.join(', ')})` : ', none changed'}`;
}

/**
 * Who gives a key what it lacks, in words. Nothing is ticked on a key: it can do what its person's CodBrand roles allow
 * (a person's own key) or what its role allows (a key made in CodBrand → API keys), so the shop's CodBrand Admin gives
 * the permission in CodBrand → Roles. `/me` → the resource's `not_granted` names it per access type (`permissions`: any
 * one of the choices; a choice in brackets needs all of its permissions; `permission_labels`, the same rule named as
 * CodBrand → Roles shows it, is shown in quotes, and the ids only where an older plugin sends no labels). A resource the
 * key holds nothing on is not listed, so then no permission can be named.
 */
function whoGives(resource, missing) {
  const rule = (access) => {
    const g = (resource?.not_granted ?? []).find((n) => n?.access === access);
    const labelled = g?.permission_labels != null;
    return [].concat((labelled ? g.permission_labels : g?.permissions) ?? [])
      .map((c) => [].concat(c).map((p) => (labelled ? `"${p}"` : p)).join(' + ')).filter(Boolean).join(' or ');
  };
  const named = missing.map((a) => rule(a) && `${a}: ${rule(a)}`).filter(Boolean);
  return `the shop's CodBrand Admin gives ${named.length ? `the permission (${named.join('; ')})` : 'the permission'} in CodBrand → Roles, to the role behind the key ` +
    '(a key kept to only some of its role\'s permissions is widened on its own form in CodBrand → API keys)';
}

/** The checks only the store can answer. Reads only; a failed read throws (it is never taken as "absent"). */
async function storeGates(api, plan, sources, record, path, catExists, errors, warnings, found) {
  const me = await api.get('me');
  const res = me.resources || {};
  await listingRatioCheck(api, plan, res, warnings);
  for (const slug of NEEDED) {
    const r = res[slug];
    const scopes = r?.scopes || [];
    const missing = ['read', 'write'].filter((s) => !scopes.includes(s));
    if (!r || missing.length) errors.push({ key: null, gate: 'door', message: `this key cannot ${missing.length ? missing.join(' + ') : 'use'} "${slug}" — ${whoGives(r, missing)}` });
    path[slug] = String(r?.path || slug.replace(/^product_/, 'product/'));
  }
  if (errors.some((e) => e.gate === 'door')) return; // without the scopes, the reads below are refused too
  errors.push(...(await openapiCheck(api, path)));
  const own = (plan.products || []).filter((p) => sources[p.key] && ownShop(p, sources[p.key]));
  if (own.length) await ownShopGates(api, plan, own, sources, me, path, errors, warnings, found);

  const catSlugs = new Set();
  for (const p of plan.products || []) {
    for (const s of p.category?.slugs || []) catSlugs.add(s);
    for (const c of p.category?.create || []) if (c.parent_slug) catSlugs.add(c.parent_slug);
  }
  const creating = new Set((plan.products || []).flatMap((p) => (p.category?.create || []).map((c) => c.slug)));
  for (const s of new Set([...catSlugs, ...creating])) {
    const found = await api.get(path.categories, { slug: s });
    catExists[s] = Array.isArray(found) && found.length > 0;
  }
  for (const s of catSlugs) if (!catExists[s] && !creating.has(s)) errors.push({ key: null, gate: 'door', message: `category "${s}" does not exist in the store — use an existing slug, or add it to category.create` });

  for (const p of plan.products || []) {
    if (record.products[p.key]?.product_id || !p.copy?.title) continue;
    const slug = slugOf(p, sources[p.key] || {});
    const taken = await api.get(path.products, { slug });
    if (Array.isArray(taken) && taken.length) errors.push({ key: p.key, gate: 'door', message: `slug "${slug}" already belongs to product ${taken[0].id} ("${taken[0].title}") — choose another copy.slug` });
  }

  // The store's variation library: a reused type keeps its display type and its "required" (libraryIssues).
  const store = {};
  for (const p of plan.products || []) {
    for (const o of (p.options || []).filter((x) => !x.drop)) {
      const slug = o.global_variation?.slug;
      if (!slug || slug in store) continue;
      const found = await api.get(path.global_variations, { slug });
      store[slug] = Array.isArray(found) && found[0] ? found[0] : null;
    }
  }
  const lib = libraryIssues(plan, store);
  errors.push(...lib.errors);
  warnings.push(...lib.warnings);
}

/**
 * For products of the merchant's own shop: the store's own currency (their prices are kept as they are, so the plan's
 * store.currency must be the real one), and the word before each kind of link (an old link opens only at the same word).
 */
async function ownShopGates(api, plan, own, sources, me, path, errors, warnings, found) {
  const res = me.resources || {};
  const can = (slug) => (res[slug]?.scopes || []).includes('read');
  if (can('stores') && plan.store?.currency) {
    const stores = await api.get(String(res.stores.path || 'stores'));
    const id = Number(me.store_scope) || 1; // an unbound key writes into store 1
    const code = (Array.isArray(stores) ? stores : []).find((s) => Number(s.id) === id)?.currency_code;
    if (code && code.toUpperCase() !== String(plan.store.currency).trim().toUpperCase()) {
      errors.push({ key: null, gate: 'price', message: `this store sells in ${code}, the plan says ${plan.store.currency} — correct store.currency, then check every price with the merchant` });
    }
  }
  // The words: the store says them (`links`); a plugin from before they could be chosen does not, and a published
  // item's own url then shows them.
  const settings = can('store_settings') ? await api.get(String(res.store_settings.path || 'store_settings')) : null;
  const wordIn = async (door) => {
    const list = await api.get(door, { per_page: 20 });
    const url = (Array.isArray(list) ? list : []).find((x) => x.url)?.url;
    return url ? decodeURIComponent(new URL(url).pathname).split('/').filter(Boolean).slice(0, -1).join('/') : null;
  };
  found.links = settings?.links || null;
  if (!found.links) {
    const product = (await wordIn(path.products)) ?? (settings ? 'product' : null);
    if (product != null) found.links = { product_link_word: product, collection_link_word: await wordIn(path.categories) };
  }
  if (!found.links) return;
  const shopify = own.some((p) => sources[p.key].handle);
  const categories = found.links.collection_link_word;
  // Said here and not only in the list of writes: a run refused for another reason stops before that list.
  const here = found.links.product_link_word || 'product';
  const differs = new Map(); // the old shop's word -> how many products
  for (const p of own) {
    const path = oldLink(p, sources[p.key], found.links)?.path;
    const word = path?.split('/').filter(Boolean).slice(0, -1).join('/');
    if (path && word !== here) differs.set(word, (differs.get(word) || 0) + 1);
  }
  for (const [word, n] of differs) warnings.push(`the store's products open at /${here}/, the old shop's at /${word ? `${word}/` : ''}: the old links of ${n} product(s) will not open here`);
  const cats = shopify && categories && categories !== 'collections';
  if (cats) warnings.push(`the store's categories open at /${categories}/, the old shop's collections at /collections/: their old links will not open here`);
  if (cats || differs.size) {
    warnings.push(settings?.links ? 'the merchant can give this store the old shop\'s words (Store → Links structure in the admin, or /docs/store_settings). Links this store already gave out then stop working, and nothing redirects them: they decide it, before this import'
      : 'this store\'s plugin version has fixed link words: the old links open only after an update that lets the merchant choose them');
  }
}

/**
 * The store's listing cards crop every photo to their own image box. When that box's ratio is not the photos'
 * ratio, a warning names the design — the import changes no design. A key that cannot read designs skips this.
 */
async function listingRatioCheck(api, plan, res, warnings) {
  const t = targetOf(plan.photos);
  if (t.error) return; // the plan's own gate names it
  const door = res.section_manager_global_settings;
  if (!door || !(door.scopes || []).includes('read')) { warnings.push('this key cannot read the store\'s designs, so the listing\'s image ratio was not compared with photos.ratio'); return; }
  const base = String(door.path || 'section_manager/global_settings');
  const want = t.width / t.height;
  let designs;
  try { designs = await api.get(base, { type: 'plist1' }); } catch (e) { warnings.push(`the store's listing designs could not be read (${e.message}) — photos.ratio not compared`); return; }
  for (const d of (Array.isArray(designs) ? designs : []).filter((x) => x.is_active !== 'no')) {
    let one;
    try { one = await api.get(`${base}/plist1/${d.id}`); } catch { continue; }
    const box = boxRatio(one?.settings?.product_image_container_style);
    if (!box) continue; // a fixed-height box (aspect-ratio:custom) has no ratio to match
    if (Math.abs(box.ratio - want) / want > 0.02) {
      warnings.push(`listing design ${d.id} ("${d.title}") shows product photos in a ${box.label} box, the photos are made at ${plan.photos.ratio} — the listing will crop them. Make one match the other (the photos: photos.ratio, then import-photos.mjs again; or the listing's image box ratio)`);
    }
  }
}

// Every field this script can send, per door. Checked against the store's own /openapi, so a plugin that
// renamed or dropped one stops the run with its name instead of answering 400 halfway through a product.
const SENDS = [
  ['post', 'products', ['title', 'slug', 'status', 'category_slugs', 'regular_price', 'sale_price', 'sku', 'featured_image_id', 'gallery_image_ids', 'short_description', 'long_description', 'extra_description']],
  ['post', 'media', ['filename', 'data_base64', 'alt', 'title']],
  ['post', 'categories', ['name', 'slug', 'parent_slug', 'description', 'img_id']],
  ['post', 'global_variations', ['slug', 'title_in_product', 'type', 'is_required', 'error_msg']],
  ['post', 'product_variations', ['product_id', 'variations']],
  ['post', 'product_variants', ['product_id', 'variants']],
];

async function openapiCheck(api, path, sends = SENDS) {
  let spec;
  try { spec = await api.get('openapi'); } catch (e) {
    console.log(`  ! could not read /openapi (${e.message}) — fields not checked against the store`);
    return [];
  }
  const errs = [];
  for (const [method, slug, fields] of sends) {
    const op = spec?.paths?.[`/${path[slug]}`]?.[method];
    const props = op?.requestBody?.content?.['application/json']?.schema?.properties;
    if (!props) continue; // this door does not describe its body — nothing to compare against
    const gone = fields.filter((f) => !(f in props));
    if (gone.length) errs.push({ key: null, gate: 'door', message: `${method.toUpperCase()} /${path[slug]} no longer accepts ${gone.join(', ')} — this copy of the skill does not match this store's plugin version` });
  }
  return errs;
}

main().then((code) => { process.exitCode = code; }, (e) => { console.error(`\n✗ ${e.message}\n  record.json keeps everything written so far; fix the cause and run again — it resumes.`); process.exitCode = 1; });
