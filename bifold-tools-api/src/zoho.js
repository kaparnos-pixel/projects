// Zoho Books link for UAE e-invoicing. Zoho Software Trading LLC is the appointed Accredited Service Provider (ASP),
// so our Books stays the set of accounts and Zoho Books is only the pipe to Peppol and the FTA.
//
// Two separate steps, on purpose:
//   1. "draft"  creates the customer (if needed) and the invoice in Zoho as a DRAFT, with our invoice number. Nothing is
//               sent to Peppol or the FTA. The draft can be checked and deleted in Zoho.
//   2. "push"   approves / marks the Zoho invoice as sent and pushes the e-invoice to Peppol. This reports it to the FTA
//               and can't be undone: corrections are made with a credit note. Needs confirm: true and full Books access.
//   "refresh"   reads the e-invoice status back from Zoho.
// Works for tax invoices and tax credit notes (a credit note points to its invoice in Zoho, so the invoice goes first).
// Pushing stays switched off until the go-live date a manager sets, so testing with drafts can't report anything.
//
// Settings (Static Web App application settings, never in the code):
//   ZOHO_DC                      data centre, default "ae" (accounts.zoho.ae / www.zohoapis.ae). Use "com" for zoho.com.
//   ZOHO_CLIENT_ID, ZOHO_CLIENT_SECRET   from a Self Client in the Zoho API Console
//   ZOHO_REFRESH_TOKEN_TECHHUB   (or ZOHO_REFRESH_TOKEN for both companies)
//   ZOHO_ORG_ID_TECHHUB          the Zoho Books organization ID (Settings > Organization profile in Zoho Books)
//   ZOHO_ORG_ID_BIFOLD, ZOHO_REFRESH_TOKEN_BIFOLD   when Bifold is added
// Scopes for the Self Client: ZohoBooks.invoices.ALL,ZohoBooks.contacts.ALL,ZohoBooks.settings.READ
//
// Storage (Table Storage "books"): PartitionKey "zoho-<co>", RowKey "d-<docId>" (link to the Zoho invoice and its
// e-invoice status) and "c-<customerId>" (link to the Zoho contact).

// Peppol IDs the MoF guidelines set for buyers who can't receive through Peppol.
const PEPPOL_NOT_IN_SCOPE = "0235:9900000098"; // buyer not subject to UAE e-invoicing
const PEPPOL_EXPORT = "0235:9900000099"; // export, receiver not registered in Peppol

module.exports = function makeZoho(H) {
  const { table, getOrNull, fail, clean, num, T } = H;
  const ZPK = co => "zoho-" + co;
  const UP = co => String(co).toUpperCase();
  const dc = () => (process.env.ZOHO_DC || "ae").replace(/^\./, "");
  const cfg = co => ({
    clientId: process.env.ZOHO_CLIENT_ID, clientSecret: process.env.ZOHO_CLIENT_SECRET,
    refresh: process.env["ZOHO_REFRESH_TOKEN_" + UP(co)] || process.env.ZOHO_REFRESH_TOKEN, org: process.env["ZOHO_ORG_ID_" + UP(co)],
  });
  const missing = co => { const c = cfg(co); return [["ZOHO_CLIENT_ID", c.clientId], ["ZOHO_CLIENT_SECRET", c.clientSecret], ["ZOHO_REFRESH_TOKEN_" + UP(co), c.refresh], ["ZOHO_ORG_ID_" + UP(co), c.org]].filter(x => !x[1]).map(x => x[0]); };
  const ready = co => !missing(co).length;

  // ---------- Zoho API ----------
  const tokens = new Map(); // co -> { token, until }
  async function token(co) {
    const t = tokens.get(co); if (t && t.until > Date.now()) return t.token;
    const c = cfg(co);
    const r = await fetch(`https://accounts.zoho.${dc()}/oauth/v2/token`, { method: "POST", headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ refresh_token: c.refresh, client_id: c.clientId, client_secret: c.clientSecret, grant_type: "refresh_token" }) }).catch(() => null);
    const j = r ? await r.json().catch(() => ({})) : {};
    if (!r || !r.ok || !j.access_token) fail(502, `Zoho sign-in failed${j.error ? ` (${clean(j.error, 80)})` : ""}. Check the Zoho client ID, secret, refresh token and data centre (ZOHO_DC=${dc()}).`);
    tokens.set(co, { token: j.access_token, until: Date.now() + (num(j.expires_in) || 3600) * 1000 - 120e3 });
    return j.access_token;
  }
  async function z(co, method, path, { query, body, soft } = {}) {
    if (!ready(co)) fail(501, `Zoho isn't connected for this company yet. Add these settings to the Static Web App: ${missing(co).join(", ")}.`);
    const q = new URLSearchParams({ organization_id: cfg(co).org, ...(query || {}) });
    const r = await fetch(`https://www.zohoapis.${dc()}/books/v3${path}?${q}`, { method,
      headers: { Authorization: "Zoho-oauthtoken " + await token(co), ...(body ? { "Content-Type": "application/json" } : {}) }, body: body ? JSON.stringify(body) : undefined }).catch(() => null);
    if (!r) fail(502, "Can't reach Zoho Books right now. Try again in a minute.");
    const j = await r.json().catch(() => ({}));
    if (!r.ok || (j.code !== undefined && j.code !== 0)) {
      if (soft) return { error: clean(j.message, 400) || `HTTP ${r.status}`, code: j.code };
      fail(r.status === 401 ? 502 : 400, `Zoho: ${clean(j.message, 400) || "the request was refused (HTTP " + r.status + ")"}`);
    }
    return j;
  }

  // ---------- links ----------
  async function getLink(co, rk) { return getOrNull(await table(T), ZPK(co), rk); }
  async function setLink(co, rk, f) { await (await table(T)).upsertEntity({ partitionKey: ZPK(co), rowKey: rk, ...f, at: new Date().toISOString() }, "Merge"); }
  const linkOut = e => e ? { zohoId: e.zohoId || "", zohoNo: e.zohoNo || "", zohoStatus: e.zohoStatus || "", zohoTotal: num(e.zohoTotal), ourTotal: num(e.ourTotal),
    einvStatus: e.einvStatus || "", einvUuid: e.einvUuid || "", einvMsg: e.einvMsg || "", pushedBy: e.pushedBy || "", pushedAt: e.pushedAt || "", by: e.by || "", at: e.at || "" } : null;

  // ---------- taxes and VAT treatments ----------
  // Standard (5%) and zero-rated lines use Zoho's taxes. Zoho's API reference doesn't document how its UAE edition marks
  // exempt, out-of-scope or domestic reverse-charge lines (tax exemptions are "US Edition only" there), so we learn it from
  // a sample: someone creates a draft invoice in Zoho with lines named "EX ...", "OS ..." and "DR ...", picks the right
  // treatment on each in Zoho's own screen, and "Learn" copies the fields Zoho used. Stored in zoho-<co> / "vatmap".
  const LINE_KEYS = ["tax_id", "tax_exemption_id", "tax_exemption_code", "tax_treatment_code", "reverse_charge_tax_id", "product_type", "tax_type", "item_tax_type"];
  const DOC_KEYS = ["is_reverse_charge_applied", "tax_exemption_id"];
  const VAT_LABEL = { SR: "standard rated 5%", ZR: "zero rated", EX: "exempt", OS: "out of scope", DR: "domestic reverse charge (electronic devices)" };
  async function taxesFor(co) {
    const j = await z(co, "GET", "/settings/taxes");
    return (j.taxes || []).filter(t => !t.is_tax_group).map(t => ({ id: String(t.tax_id), name: t.tax_name, pct: num(t.tax_percentage) }));
  }
  async function vatMap(co) { const e = await getLink(co, "vatmap"); try { return e && e.map ? JSON.parse(e.map) : {}; } catch { return {}; } }
  // What to put on a Zoho line (and on the document) for one of our VAT codes.
  function vatFields(taxes, map, vat) {
    const m = map[vat];
    if (m && m.line) return { line: m.line, doc: m.doc || {} };
    if (vat === "SR") { const t = taxes.find(x => x.pct === 5); if (!t) fail(400, "Zoho Books has no 5% VAT tax set up. Add it in Zoho Books > Settings > Taxes."); return { line: { tax_id: t.id }, doc: {} }; }
    if (vat === "ZR") { const t = taxes.find(x => x.pct === 0 && /zero/i.test(x.name)) || taxes.find(x => x.pct === 0); if (!t) fail(400, "Zoho Books has no zero-rated (0%) tax set up. Add it in Zoho Books > Settings > Taxes."); return { line: { tax_id: t.id }, doc: {} }; }
    fail(400, `This document has a ${VAT_LABEL[vat] || vat} line, and Books hasn't learned yet how Zoho marks that treatment. In Books > Settings > E-invoicing, follow "Teach Books Zoho's VAT treatments" once, then send again.`);
  }
  // Reads a sample Zoho draft invoice and stores the fields Zoho used for each treatment, keyed by the line name's first word.
  async function learn(user, co, number) {
    const no = clean(number, 50).trim(); if (!no) fail(400, "Enter the number of the sample invoice in Zoho.");
    const list = await z(co, "GET", "/invoices", { query: { invoice_number: no } });
    const hit = (list.invoices || []).find(x => x.invoice_number === no); if (!hit) fail(404, `Zoho has no invoice numbered ${no}.`);
    const inv = (await z(co, "GET", `/invoices/${hit.invoice_id}`)).invoice || {};
    const map = await vatMap(co), learned = [];
    (inv.line_items || []).forEach(l => {
      const code = String(l.name || "").trim().split(/[\s:\-]+/)[0].toUpperCase();
      if (!VAT_LABEL[code]) return;
      const line = {}; LINE_KEYS.forEach(k => { if (l[k] !== undefined && l[k] !== null && l[k] !== "") line[k] = typeof l[k] === "number" ? String(l[k]) : l[k]; });
      if (!line.tax_id) line.tax_id = ""; // an explicit empty tax: Zoho's way of saying "no VAT tax" on the line
      const doc = {}; if (code === "DR") DOC_KEYS.forEach(k => { if (inv[k] !== undefined && inv[k] !== "" && inv[k] !== null) doc[k] = inv[k]; });
      map[code] = { line, doc, from: no, tax: clean(l.tax_name || l.tax_exemption_code || "", 80), pct: num(l.tax_percentage) };
      learned.push(`${code}: ${map[code].tax || "no tax"}${Object.keys(line).filter(k => k !== "tax_id").length ? " (" + Object.keys(line).filter(k => k !== "tax_id").join(", ") + ")" : ""}`);
    });
    if (!learned.length) fail(400, `Invoice ${no} has no lines whose name starts with EX, OS, DR, ZR or SR.`);
    await setLink(co, "vatmap", { map: JSON.stringify(map), by: user.email });
    if (user.aud) { user.aud.name = "Zoho VAT treatments"; user.aud.changes = learned; }
    return { learned, map: mapOut(map) };
  }
  const mapOut = map => Object.fromEntries(Object.entries(map).map(([k, v]) => [k, { tax: v.tax, pct: v.pct, from: v.from, fields: Object.keys(v.line || {}).concat(Object.keys(v.doc || {})) }]));

  // ---------- customer ----------
  // Zoho's UAE edition needs a place of supply on every contact. Per the API reference the emirate goes in the contact's
  // "country_code" (which Zoho treats as the place of supply), "place_of_supply" on a contact takes the GCC country (AE),
  // and an invoice's "place_of_supply" takes the emirate code.
  const EMIRATE = { "Abu Dhabi": "AB", "Ajman": "AJ", "Dubai": "DU", "Fujairah": "FU", "Ras Al Khaimah": "RA", "Sharjah": "SH", "Umm Al Quwain": "UM" };
  const emirateCode = e => EMIRATE[e] || EMIRATE[Object.keys(EMIRATE).find(k => k.toLowerCase() === String(e || "").trim().toLowerCase())] || "";
  const placeFields = em => ({ country_code: emirateCode(em) || "AE", place_of_supply: "AE" });
  // Our Books is the master for customer details: every send brings the Zoho contact up to date (name, TRN, VAT treatment,
  // address, place of supply), so a change in Books reaches the next e-invoice.
  function contactBody(c, emirate) {
    const em = String(emirate || c.emirate || "").trim();
    const body = { contact_name: c.name, company_name: c.name,
      billing_address: { address: clean(c.street || c.address, 500), city: em || undefined, state: em || undefined, country: "United Arab Emirates" }, ...placeFields(em) };
    if (c.trn) { body.tax_treatment = "vat_registered"; body.tax_reg_no = c.trn; } else body.tax_treatment = "vat_not_registered";
    return body;
  }
  async function contactId(co, c, user, emirate) {
    if (c.trn && !clean(c.street || c.address, 500).replace(/[\s,]/g, "")) fail(400, `${c.name} has no address in Books. Add it to the customer (street and emirate) so it appears on the e-invoice, then send again.`);
    const lk = await getLink(co, "c-" + c.id);
    let id = lk && lk.zohoId;
    if (id && (await z(co, "GET", `/contacts/${id}`, { soft: true })).error) id = ""; // deleted in Zoho: find or create again
    if (!id) {
      const found = await z(co, "GET", "/contacts", { query: { contact_type: "customer", search_text: c.name.slice(0, 100) } });
      const norm = s => String(s || "").toLowerCase().replace(/[^a-z0-9]/g, "");
      const m = (found.contacts || []).find(x => c.trn && String(x.tax_reg_no || "") === c.trn) || (found.contacts || []).find(x => norm(x.contact_name) === norm(c.name));
      if (m) id = String(m.contact_id);
    }
    const body = contactBody(c, emirate);
    if (id) await z(co, "PUT", `/contacts/${id}`, { body });
    else {
      if (c.email) body.contact_persons = [{ first_name: (c.attention || c.name).slice(0, 100), email: c.email, phone: c.phone || undefined, is_primary_contact: true }];
      id = String((await z(co, "POST", "/contacts", { body: { ...body, contact_type: "customer" } })).contact.contact_id);
    }
    await setLink(co, "c-" + c.id, { zohoId: id, name: c.name, by: user.email });
    return id;
  }

  // ---------- invoices and credit notes ----------
  // PINT AE needs a UN/CEFACT unit code on every line. Our free-text units map to the common ones; anything else is "one" (C62).
  const UNITS = [[/^(pc|pcs|piece|pieces|nos?|no\.|each|ea|unit|units|qty|)$/i, "H87"], [/^(hr|hrs|hour|hours)$/i, "HUR"], [/^(day|days)$/i, "DAY"], [/^(month|months|mo)$/i, "MON"],
    [/^(year|years|yr|yrs)$/i, "ANN"], [/^(kg|kgs)$/i, "KGM"], [/^(m|mtr|mtrs|meter|meters|metre|metres)$/i, "MTR"], [/^(box|boxes)$/i, "BX"], [/^(set|sets)$/i, "SET"], [/^(lot|lots|ls|lump ?sum|job)$/i, "C62"]];
  const unitCode = u => { const t = String(u || "").trim(); const m = UNITS.find(([re]) => re.test(t)); return m ? m[1] : "C62"; };
  const KIND = {
    invoice: { path: "/invoices", key: "invoice", id: "invoice_id", no: "invoice_number", label: "Tax invoice" },
    creditnote: { path: "/creditnotes", key: "creditnote", id: "creditnote_id", no: "creditnote_number", label: "Tax credit note" },
  };
  // UAE credit notes need one of Zoho's reason codes; ours is free text, so pick the closest.
  function reasonCode(r) {
    const t = String(r || "").toLowerCase();
    if (/return/.test(t)) return "return_of_goods_or_services";
    if (/cancel/.test(t)) return "supply_cancellation";
    if (/volume|rebate|discount/.test(t)) return "volume_discount";
    if (/treatment|vat (rate|code)|wrong vat|tax error/.test(t)) return "tax_treatment_error";
    if (/price|rate|adjust|correction|overcharg|undercharg|amount/.test(t)) return "consideration_adjustment";
    return "others";
  }
  function docBody(kind, d, custId, taxes, map, emirate, zInvoiceId) {
    const lines = d.lines || [];
    if (!lines.length) fail(400, "This document has no lines.");
    const docExtra = {};
    const line_items = lines.map(l => {
      const v = vatFields(taxes, map, l.vat); Object.assign(docExtra, v.doc);
      const li = { name: clean(l.name, 100), description: clean(l.description, 2000) || undefined, quantity: num(l.qty), rate: num(l.rate),
        discount: num(l.discPct) ? `${num(l.discPct)}%` : undefined, unit: clean(l.unit, 20) || undefined, unitkey_code: unitCode(l.unit), ...v.line };
      if (kind === "creditnote" && zInvoiceId) li.invoice_id = zInvoiceId;
      return li;
    });
    const body = { customer_id: custId, date: d.date, place_of_supply: emirateCode(emirate) || undefined, is_inclusive_tax: false,
      notes: clean(d.notes, 2000) || undefined, terms: clean(d.terms, 2000) || undefined, line_items, ...docExtra };
    if (kind === "invoice") Object.assign(body, { invoice_number: d.number, due_date: d.dueDate || d.date, reference_number: clean(d.poRef || d.ref, 50) || undefined });
    else Object.assign(body, { creditnote_number: d.number, reference_number: clean(d.invoiceNo, 50) || undefined, reason_for_credit_debit_note: reasonCode(d.reason),
      notes: clean([d.reason ? "Reason: " + d.reason : "", d.notes].filter(Boolean).join("\n"), 2000) || undefined });
    // Customers with no TRN can't receive through Peppol: Zoho routes them to the predefined "not subject" Peppol ID.
    if (!d.contactTrn) body.registration_details = { electronic_address_value: PEPPOL_NOT_IN_SCOPE };
    return body;
  }

  async function draft(user, co, d, customer) {
    const K = KIND[d.type]; if (!K) fail(400, "Only tax invoices and tax credit notes go to Zoho.");
    const [taxes, map] = await Promise.all([taxesFor(co), vatMap(co)]);
    let zInv = "";
    if (d.type === "creditnote") {
      const il = d.invoiceId ? await getLink(co, "d-" + d.invoiceId) : null;
      if (!il || !il.zohoId) fail(400, `Send the original invoice${d.invoiceNo ? " " + d.invoiceNo : ""} to Zoho first. A credit note in Zoho must point to its invoice there.`);
      zInv = il.zohoId;
    }
    const em = d.placeOfSupply || customer.emirate || d.emirate;
    docBody(d.type, d, "check", taxes, map, em, zInv); // checks every line's VAT treatment before anything is created in Zoho
    const custId = await contactId(co, customer, user, customer.emirate || d.placeOfSupply || d.emirate);
    const body = docBody(d.type, d, custId, taxes, map, em, zInv);
    const q = { ignore_auto_number_generation: "true", ...(zInv ? { invoice_id: zInv } : {}) };
    const lk = await getLink(co, "d-" + d.id);
    let doc;
    if (lk && lk.zohoId) {
      const cur = await z(co, "GET", `${K.path}/${lk.zohoId}`, { soft: true });
      const c = cur[K.key];
      if (c && c.status !== "draft") fail(400, `${K.label} ${d.number} is already ${c.status} in Zoho, so it can't be replaced. Use Refresh status.`);
      // Zoho copies the customer's address onto a document when it is created, so a replaced draft is deleted and made again.
      if (c) await z(co, "DELETE", `${K.path}/${lk.zohoId}`);
    }
    if (!doc) doc = (await z(co, "POST", K.path, { query: q, body }))[K.key];
    await setLink(co, "d-" + d.id, { zohoId: String(doc[K.id]), zohoNo: doc[K.no], zohoStatus: doc.status, zohoTotal: num(doc.total), ourTotal: num(d.total), number: d.number, kind: d.type, by: user.email, einvMsg: "" });
    if (user.aud) { user.aud.name = `${K.label} ${d.number}`; user.aud.changes = [`sent to Zoho as draft (${doc[K.no]}, AED ${num(doc.total).toFixed(2)})`]; }
    return status(co, d);
  }

  // Pull out the e-invoice state, whatever the response calls it.
  function einvFrom(j) {
    const flat = {}; const walk = (o, depth) => { if (!o || typeof o !== "object" || depth > 4) return; Object.entries(o).forEach(([k, v]) => { if (v && typeof v === "object") walk(v, depth + 1); else if (flat[k] === undefined) flat[k] = v; }); };
    walk(j && (j.einvoice || j.einvoice_details || j.data || j), 0);
    const pick = re => { const k = Object.keys(flat).find(x => re.test(x) && flat[x] !== "" && flat[x] != null); return k ? String(flat[k]) : ""; };
    return { einvStatus: clean(pick(/status_formatted$/) || pick(/^(einvoice_)?status$/) || pick(/status/), 60), einvUuid: clean(pick(/uuid/i), 80), einvMsg: clean(pick(/error|reason|message/i), 400) };
  }

  async function push(user, co, d, body) {
    const K = KIND[d.type]; if (!K) fail(400, "Only tax invoices and tax credit notes go to Zoho.");
    if (!body || body.confirm !== true) fail(400, "Pushing reports the document to the FTA and can't be undone. Confirm to continue.");
    if (!await live(co)) fail(400, "E-invoicing isn't live for this company yet, so pushing is switched off. A manager can set the go-live date in Books > Settings > E-invoicing.");
    const lk = await getLink(co, "d-" + d.id);
    if (!lk || !lk.zohoId) fail(400, "Send it to Zoho as a draft first, and check it there.");
    const P = `${K.path}/${lk.zohoId}`;
    let doc = (await z(co, "GET", P))[K.key];
    if (Math.abs(num(doc.total) - num(d.total)) > 0.01) fail(400, `Zoho's total (AED ${num(doc.total).toFixed(2)}) doesn't match ours (AED ${num(d.total).toFixed(2)}). Send it to Zoho again before pushing.`);
    if (d.type === "creditnote") {
      const il = await getLink(co, "d-" + d.invoiceId);
      if (!il || !/push/i.test(il.einvStatus || "")) fail(400, `Push the original invoice${d.invoiceNo ? " " + d.invoiceNo : ""} first. A credit note can only correct an e-invoice that has been reported.`);
    }
    const steps = [];
    if (["draft", "pending_approval"].includes(doc.status)) {
      const s = await z(co, "POST", d.type === "invoice" ? `${P}/status/sent` : `${P}/converttoopen`, { soft: true });
      if (s.error) { const a = await z(co, "POST", `${P}/approve`, { soft: true }); steps.push(a.error ? `approve: ${a.error}` : "approved"); if (a.error) steps.push(`open: ${s.error}`); }
      else steps.push(d.type === "invoice" ? "marked as sent" : "opened");
    }
    const p = await z(co, "POST", `${P}/einvoice/push`, { soft: true });
    steps.push(p.error ? `push: ${p.error}` : "pushed");
    const e = await z(co, "GET", `${P}/einvoice`, { soft: true });
    doc = (await z(co, "GET", P))[K.key];
    const ei = e.error ? { einvStatus: p.error ? "push failed" : "pushed", einvUuid: "", einvMsg: p.error || e.error } : einvFrom(e);
    if (p.error && !ei.einvMsg) ei.einvMsg = p.error;
    await setLink(co, "d-" + d.id, { zohoStatus: doc.status, zohoTotal: num(doc.total), ...ei, pushedBy: user.email, pushedAt: new Date().toISOString(), steps: steps.join("; ").slice(0, 1000) });
    if (user.aud) { user.aud.name = `${K.label} ${d.number}`; user.aud.changes = [`e-invoice push: ${steps.join("; ")}`]; }
    return { ...await status(co, d), steps };
  }

  async function refresh(user, co, d) {
    const K = KIND[d.type]; const lk = await getLink(co, "d-" + d.id);
    if (!K || !lk || !lk.zohoId) return status(co, d);
    const r = await z(co, "GET", `${K.path}/${lk.zohoId}`, { soft: true });
    if (r.error) { await setLink(co, "d-" + d.id, { zohoStatus: "not found in Zoho", einvMsg: r.error }); return status(co, d); }
    const doc = r[K.key], f = { zohoStatus: doc.status, zohoTotal: num(doc.total) };
    if (doc.status !== "draft") { const e = await z(co, "GET", `${K.path}/${lk.zohoId}/einvoice`, { soft: true }); if (!e.error) Object.assign(f, einvFrom(e)); }
    await setLink(co, "d-" + d.id, f);
    return status(co, d);
  }

  // ---------- go-live switch ----------
  // Until the go-live date (set by a manager), pushing is refused, so testing with drafts can't report anything to the FTA.
  const today = () => new Date(Date.now() + 4 * 3600e3).toISOString().slice(0, 10);
  async function goLive(co) { const e = await getLink(co, "golive"); return e && e.date || ""; }
  async function live(co) { const g = await goLive(co); return !!g && g <= today(); }
  async function setGoLive(user, co, date) {
    if (!user.isManager) fail(403, "Only a manager can set the e-invoicing go-live date.");
    const v = clean(date, 10); if (v && !/^\d{4}-\d{2}-\d{2}$/.test(v)) fail(400, "The go-live date is not valid.");
    await setLink(co, "golive", { date: v, by: user.email });
    if (user.aud) { user.aud.name = "E-invoicing go-live date"; user.aud.changes = [v || "cleared (pushing off)"]; }
    return settingsOut(co);
  }

  async function status(co, d) { return { configured: ready(co), missing: missing(co), dc: dc(), live: await live(co), goLive: await goLive(co), link: linkOut(await getLink(co, "d-" + d.id)) }; }

  // Connection test: signs in and reads the organisation and its VAT taxes.
  async function test(co) {
    if (!ready(co)) return { configured: false, missing: missing(co), dc: dc() };
    const [o, taxes] = await Promise.all([z(co, "GET", `/organizations/${cfg(co).org}`, { soft: true }), taxesFor(co)]);
    const org = o.organization || {};
    return { configured: true, dc: dc(), org: { name: org.name || "", id: cfg(co).org, currency: org.currency_code || "", country: org.country || "" }, taxes };
  }
  async function settingsOut(co) {
    const [g, map, imp] = await Promise.all([goLive(co), vatMap(co), getLink(co, "billimport")]);
    return { configured: ready(co), missing: missing(co), dc: dc(), goLive: g, live: await live(co), vat: mapOut(map), lastImport: imp ? { at: imp.at, by: imp.by, summary: imp.summary || "" } : null };
  }

  // ---------- supplier e-invoices ----------
  // Zoho's API has no endpoint for e-invoices received through Peppol, and Zoho's own guide has them reviewed and converted
  // to bills under Purchases. So: convert them to bills in Zoho, then this imports those Zoho bills as DRAFT bills here,
  // matched to our supplier by TRN (or created), for someone to check, choose accounts and post. Each Zoho bill once.
  async function importBills(user, co, H2, since) {
    const from = clean(since, 10) || new Date(Date.now() - 60 * 864e5).toISOString().slice(0, 10);
    if (!/^\d{4}-\d{2}-\d{2}$/.test(from)) fail(400, "The from date is not valid.");
    const list = [];
    for (let page = 1; page <= 10; page++) {
      const j = await z(co, "GET", "/bills", { query: { date_start: from, per_page: "200", page: String(page), sort_column: "date" } });
      list.push(...(j.bills || []));
      if (!(j.page_context && j.page_context.has_more_page)) break;
    }
    const vendors = await H2.vendors(user);
    const norm = s => String(s || "").toLowerCase().replace(/[^a-z0-9]/g, "");
    const out = { created: [], skipped: 0, failed: [] };
    const vatOf = (l, docRc) => {
      const n = String(l.tax_name || "").toLowerCase();
      if (docRc || /reverse/.test(n)) return "DR";
      if (/exempt/.test(n)) return "EX";
      if (/out of scope|out-of-scope/.test(n)) return "OS";
      return num(l.tax_percentage) >= 5 ? "SR" : l.tax_id ? "ZR" : "OS";
    };
    for (const b of list) {
      const rk = "b-" + b.bill_id;
      if (await getLink(co, rk)) { out.skipped++; continue; }
      try {
        const full = (await z(co, "GET", `/bills/${b.bill_id}`)).bill || b;
        const vc = full.vendor_id ? ((await z(co, "GET", `/contacts/${full.vendor_id}`, { soft: true })).contact || {}) : {};
        const trn = String(vc.tax_reg_no || full.tax_reg_no || "").replace(/\D/g, "");
        let v = (trn && vendors.find(x => String(x.trn || "").replace(/\D/g, "") === trn)) || vendors.find(x => norm(x.name) === norm(full.vendor_name));
        if (!v) { v = await H2.addVendor(user, { name: full.vendor_name || vc.contact_name || "Supplier", trn: trn.length === 15 ? trn : "", email: vc.email || "", phone: vc.phone || "", address: "", emirate: "" }); vendors.push(v); }
        const ref = clean(full.bill_number || full.reference_number, 80) || "ZOHO-" + b.bill_id;
        if (await H2.billExists(co, v.id, ref)) { await setLink(co, rk, { skipped: "already in Books", ref, by: user.email }); out.skipped++; continue; }
        const rc = !!full.is_reverse_charge_applied;
        const lines = (full.line_items || []).map(l => ({ name: clean(l.name || l.description || "Item", 300), description: clean(l.name ? l.description : "", 2000), qty: num(l.quantity) || 1,
          rate: num(l.rate), discPct: /%$/.test(String(l.discount || "")) ? num(String(l.discount).replace("%", "")) : 0, unit: clean(l.unit, 20), vat: vatOf(l, rc), account: l.product_type === "goods" ? "5000" : "6950" }));
        const doc = await H2.createBill(user, { type: "bill", status: "draft", contactId: v.id, ref, date: full.date, dueDate: full.due_date && full.due_date >= full.date ? full.due_date : "",
          notes: `Received as an e-invoice through Zoho (bill ${clean(full.bill_number, 50)}). Check accounts and VAT, then post.`, lines });
        await setLink(co, rk, { docId: doc.id, ref, supplier: v.name, total: num(full.total), by: user.email });
        out.created.push({ id: doc.id, supplier: v.name, ref, total: num(full.total), ourTotal: num(doc.total) });
      } catch (e) { out.failed.push({ ref: clean(b.bill_number, 80), supplier: clean(b.vendor_name, 150), error: clean(e.message, 300) }); }
    }
    const summary = `${out.created.length} imported, ${out.skipped} already in Books, ${out.failed.length} failed (from ${from})`;
    await setLink(co, "billimport", { summary, by: user.email });
    if (user.aud) { user.aud.name = "Supplier e-invoices from Zoho"; user.aud.changes = [summary]; }
    return { ...out, summary };
  }

  return { ready, status, test, draft, push, refresh, learn, settingsOut, setGoLive, importBills, PEPPOL_NOT_IN_SCOPE, PEPPOL_EXPORT };
};
