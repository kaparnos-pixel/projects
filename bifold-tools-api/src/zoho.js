// Zoho Books link for UAE e-invoicing. Zoho Software Trading LLC is the appointed Accredited Service Provider (ASP),
// so our Books stays the set of accounts and Zoho Books is only the pipe to Peppol and the FTA.
//
// Two separate steps, on purpose:
//   1. "draft"  creates the customer (if needed) and the invoice in Zoho as a DRAFT, with our invoice number. Nothing is
//               sent to Peppol or the FTA. The draft can be checked and deleted in Zoho.
//   2. "push"   approves / marks the Zoho invoice as sent and pushes the e-invoice to Peppol. This reports it to the FTA
//               and can't be undone: corrections are made with a credit note. Needs confirm: true and full Books access.
//   "refresh"   reads the e-invoice status back from Zoho.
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

  // ---------- taxes ----------
  async function taxesFor(co) {
    const j = await z(co, "GET", "/settings/taxes");
    return (j.taxes || []).filter(t => !t.is_tax_group).map(t => ({ id: String(t.tax_id), name: t.tax_name, pct: num(t.tax_percentage) }));
  }
  function taxIdFor(taxes, vat) {
    if (vat === "SR") { const t = taxes.find(x => x.pct === 5); if (!t) fail(400, "Zoho Books has no 5% VAT tax set up. Add it in Zoho Books > Settings > Taxes."); return t.id; }
    if (vat === "ZR") { const t = taxes.find(x => x.pct === 0 && /zero/i.test(x.name)) || taxes.find(x => x.pct === 0); if (!t) fail(400, "Zoho Books has no zero-rated (0%) tax set up. Add it in Zoho Books > Settings > Taxes."); return t.id; }
    // Exempt, out of scope and domestic reverse charge need Zoho's exemption / reverse-charge fields. Not in this first version.
    fail(400, `This invoice has a line with VAT treatment "${vat}". The Zoho link handles standard-rated (5%) and zero-rated lines for now; exempt, out-of-scope and reverse-charge lines come next.`);
  }

  // ---------- customer ----------
  // Zoho's UAE edition needs a place of supply on every contact. Per the API reference the emirate goes in the contact's
  // "country_code" (which Zoho treats as the place of supply), "place_of_supply" on a contact takes the GCC country (AE),
  // and an invoice's "place_of_supply" takes the emirate code.
  const EMIRATE = { "Abu Dhabi": "AB", "Ajman": "AJ", "Dubai": "DU", "Fujairah": "FU", "Ras Al Khaimah": "RA", "Sharjah": "SH", "Umm Al Quwain": "UM" };
  const emirateCode = e => EMIRATE[e] || EMIRATE[Object.keys(EMIRATE).find(k => k.toLowerCase() === String(e || "").trim().toLowerCase())] || "";
  const placeFields = em => ({ country_code: emirateCode(em) || "AE", place_of_supply: "AE" });
  async function contactId(co, c, user, emirate) {
    const lk = await getLink(co, "c-" + c.id);
    if (lk && lk.zohoId && lk.placeV === 2) return lk.zohoId; // links made before the country_code fix get updated once
    const found = await z(co, "GET", "/contacts", { query: { contact_type: "customer", search_text: c.name.slice(0, 100) } });
    const norm = s => String(s || "").toLowerCase().replace(/[^a-z0-9]/g, "");
    let m = (found.contacts || []).find(x => c.trn && String(x.tax_reg_no || "") === c.trn) || (found.contacts || []).find(x => norm(x.contact_name) === norm(c.name));
    if (lk && lk.zohoId && !m) m = { contact_id: lk.zohoId };
    if (!m) {
      const body = { contact_name: c.name, company_name: c.name, contact_type: "customer", billing_address: { address: c.address.slice(0, 500) } };
      if (c.trn) { body.tax_treatment = "vat_registered"; body.tax_reg_no = c.trn; } else body.tax_treatment = "vat_not_registered";
      if (c.email) body.contact_persons = [{ first_name: (c.attention || c.name).slice(0, 100), email: c.email, phone: c.phone || undefined, is_primary_contact: true }];
      m = (await z(co, "POST", "/contacts", { body: { ...body, ...placeFields(emirate) } })).contact;
    } else {
      // An existing Zoho contact (or one created before this fix) may have no place of supply yet.
      const full = (await z(co, "GET", `/contacts/${m.contact_id}`)).contact || {};
      await z(co, "PUT", `/contacts/${m.contact_id}`, { body: { contact_name: full.contact_name || c.name, ...placeFields(emirate) } });
    }
    await setLink(co, "c-" + c.id, { zohoId: String(m.contact_id), name: c.name, placeV: 2, by: user.email });
    return String(m.contact_id);
  }

  // ---------- invoice ----------
  // PINT AE needs a UN/CEFACT unit code on every line. Our free-text units map to the common ones; anything else is "one" (C62).
  const UNITS = [[/^(pc|pcs|piece|pieces|nos?|no\.|each|ea|unit|units|qty|)$/i, "H87"], [/^(hr|hrs|hour|hours)$/i, "HUR"], [/^(day|days)$/i, "DAY"], [/^(month|months|mo)$/i, "MON"],
    [/^(year|years|yr|yrs)$/i, "ANN"], [/^(kg|kgs)$/i, "KGM"], [/^(m|mtr|mtrs|meter|meters|metre|metres)$/i, "MTR"], [/^(box|boxes)$/i, "BX"], [/^(set|sets)$/i, "SET"], [/^(lot|lots|ls|lump ?sum|job)$/i, "C62"]];
  const unitCode = u => { const t = String(u || "").trim(); const m = UNITS.find(([re]) => re.test(t)); return m ? m[1] : "C62"; };
  function invoiceBody(d, custId, taxes, emirate) {
    const lines = d.lines || [];
    if (!lines.length) fail(400, "This invoice has no lines.");
    const body = {
      customer_id: custId, invoice_number: d.number, date: d.date, due_date: d.dueDate || d.date, reference_number: clean(d.poRef || d.ref, 50) || undefined,
      place_of_supply: emirateCode(emirate) || undefined, is_inclusive_tax: false, notes: clean(d.notes, 2000) || undefined, terms: clean(d.terms, 2000) || undefined,
      line_items: lines.map(l => ({ name: clean(l.name, 100), description: clean(l.description, 2000) || undefined, quantity: num(l.qty), rate: num(l.rate),
        discount: num(l.discPct) ? `${num(l.discPct)}%` : undefined, tax_id: taxIdFor(taxes, l.vat), unit: clean(l.unit, 20) || undefined, unitkey_code: unitCode(l.unit) })),
    };
    // Customers with no TRN can't receive through Peppol: Zoho routes them to the predefined "not subject" Peppol ID.
    if (!d.contactTrn) body.registration_details = { electronic_address_value: PEPPOL_NOT_IN_SCOPE };
    return body;
  }

  async function draft(user, co, d, customer) {
    const taxes = await taxesFor(co);
    invoiceBody(d, "check", taxes); // checks every line's VAT treatment before anything is created in Zoho
    const custId = await contactId(co, customer, user, customer.emirate || d.placeOfSupply || d.emirate);
    const body = invoiceBody(d, custId, taxes, d.placeOfSupply || customer.emirate || d.emirate);
    const lk = await getLink(co, "d-" + d.id);
    let inv;
    if (lk && lk.zohoId) {
      const cur = await z(co, "GET", `/invoices/${lk.zohoId}`, { soft: true });
      if (cur.invoice && cur.invoice.status !== "draft") fail(400, `Invoice ${d.number} is already ${cur.invoice.status} in Zoho, so it can't be replaced. Use Refresh status.`);
      inv = cur.invoice ? (await z(co, "PUT", `/invoices/${lk.zohoId}`, { query: { ignore_auto_number_generation: "true" }, body })).invoice : null;
    }
    if (!inv) inv = (await z(co, "POST", "/invoices", { query: { ignore_auto_number_generation: "true" }, body })).invoice;
    const f = { zohoId: String(inv.invoice_id), zohoNo: inv.invoice_number, zohoStatus: inv.status, zohoTotal: num(inv.total), ourTotal: num(d.total), number: d.number, by: user.email };
    await setLink(co, "d-" + d.id, f);
    if (user.aud) { user.aud.name = `Tax invoice ${d.number}`; user.aud.changes = [`sent to Zoho as draft (${inv.invoice_number}, AED ${num(inv.total).toFixed(2)})`]; }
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
    if (!body || body.confirm !== true) fail(400, "Pushing reports the invoice to the FTA and can't be undone. Confirm to continue.");
    const lk = await getLink(co, "d-" + d.id);
    if (!lk || !lk.zohoId) fail(400, "Send the invoice to Zoho as a draft first, and check it there.");
    let inv = (await z(co, "GET", `/invoices/${lk.zohoId}`)).invoice;
    if (Math.abs(num(inv.total) - num(d.total)) > 0.01) fail(400, `Zoho's total (AED ${num(inv.total).toFixed(2)}) doesn't match ours (AED ${num(d.total).toFixed(2)}). Send it to Zoho again before pushing.`);
    const steps = [];
    if (["draft", "pending_approval"].includes(inv.status)) {
      const s = await z(co, "POST", `/invoices/${lk.zohoId}/status/sent`, { soft: true });
      if (s.error) { const a = await z(co, "POST", `/invoices/${lk.zohoId}/approve`, { soft: true }); steps.push(a.error ? `approve: ${a.error}` : "approved"); if (a.error) steps.push(`mark sent: ${s.error}`); }
      else steps.push("marked as sent");
    }
    const p = await z(co, "POST", `/invoices/${lk.zohoId}/einvoice/push`, { soft: true });
    steps.push(p.error ? `push: ${p.error}` : "pushed");
    const e = await z(co, "GET", `/invoices/${lk.zohoId}/einvoice`, { soft: true });
    inv = (await z(co, "GET", `/invoices/${lk.zohoId}`)).invoice;
    const ei = e.error ? { einvStatus: p.error ? "push failed" : "pushed", einvUuid: "", einvMsg: p.error || e.error } : einvFrom(e);
    if (p.error && !ei.einvMsg) ei.einvMsg = p.error;
    await setLink(co, "d-" + d.id, { zohoStatus: inv.status, zohoTotal: num(inv.total), ...ei, pushedBy: user.email, pushedAt: new Date().toISOString(), steps: steps.join("; ").slice(0, 1000) });
    if (user.aud) { user.aud.name = `Tax invoice ${d.number}`; user.aud.changes = [`e-invoice push: ${steps.join("; ")}`]; }
    return { ...await status(co, d), steps };
  }

  async function refresh(user, co, d) {
    const lk = await getLink(co, "d-" + d.id);
    if (!lk || !lk.zohoId) return status(co, d);
    const inv = await z(co, "GET", `/invoices/${lk.zohoId}`, { soft: true });
    if (inv.error) { await setLink(co, "d-" + d.id, { zohoStatus: "not found in Zoho", einvMsg: inv.error }); return status(co, d); }
    const f = { zohoStatus: inv.invoice.status, zohoTotal: num(inv.invoice.total) };
    if (inv.invoice.status !== "draft") { const e = await z(co, "GET", `/invoices/${lk.zohoId}/einvoice`, { soft: true }); if (!e.error) Object.assign(f, einvFrom(e)); }
    await setLink(co, "d-" + d.id, f);
    return status(co, d);
  }

  async function status(co, d) { return { configured: ready(co), missing: missing(co), dc: dc(), link: linkOut(await getLink(co, "d-" + d.id)) }; }

  // Connection test: signs in and reads the organisation and its VAT taxes.
  async function test(co) {
    if (!ready(co)) return { configured: false, missing: missing(co), dc: dc() };
    const [o, taxes] = await Promise.all([z(co, "GET", `/organizations/${cfg(co).org}`, { soft: true }), taxesFor(co)]);
    const org = o.organization || {};
    return { configured: true, dc: dc(), org: { name: org.name || "", id: cfg(co).org, currency: org.currency_code || "", country: org.country || "" }, taxes };
  }

  return { ready, status, test, draft, push, refresh, PEPPOL_NOT_IN_SCOPE, PEPPOL_EXPORT };
};
