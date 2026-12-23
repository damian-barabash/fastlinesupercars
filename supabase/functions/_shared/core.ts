// FASTLINESUPERCARS — wspólny rdzeń funkcji edge (baza, storage, PDF vouchera, maile,
// realizacja opłaconego zamówienia). Używane przez `shop` i `tpay-notify`.
import { PDFDocument, rgb } from 'https://esm.sh/pdf-lib@1.17.1'
import fontkit from 'https://esm.sh/@pdf-lib/fontkit@1.1.1'
import { officeEmails, sendOffice } from './office.ts'

export const SB_URL = Deno.env.get('SUPABASE_URL')!
export const SERVICE_KEY = Deno.env.get('SUPABASE_SERVICE_ROLE_KEY')!
export const RESEND_KEY = Deno.env.get('RESEND_KEY') ?? ''
export const FROM = Deno.env.get('SHOP_FROM_EMAIL') ?? 'Fastline Supercars <rezerwacja@fastlinesupercars.pl>'
export const CONTACT_TO = 'rezerwacje@fastlinesupercars.pl'
export const SITE = (Deno.env.get('SITE_URL') ?? 'https://fastlinesupercars.pl').replace(/\/$/, '')

export const CORS = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Headers': 'authorization, x-client-info, apikey, content-type',
  'Access-Control-Allow-Methods': 'POST, OPTIONS',
}
export const J = (d: unknown, s = 200) =>
  new Response(JSON.stringify(d), { status: s, headers: { ...CORS, 'Content-Type': 'application/json' } })

export async function db(path: string, init: RequestInit = {}) {
  const r = await fetch(`${SB_URL}/rest/v1/${path}`, {
    ...init,
    headers: {
      apikey: SERVICE_KEY, Authorization: `Bearer ${SERVICE_KEY}`,
      'Content-Type': 'application/json', Prefer: 'return=representation',
      ...(init.headers || {}),
    },
  })
  if (!r.ok) throw new Error(`db ${path}: ${r.status} ${await r.text()}`)
  const t = await r.text()
  return t ? JSON.parse(t) : null
}

/**
 * Wywołanie funkcji SQL (`/rest/v1/rpc/...`). Operacje na bonach kwotowych muszą być atomowe,
 * a tego nie da się zrobić kilkoma zapytaniami REST — stąd funkcje w bazie (migracja 004).
 * Zwraca `{ ok, data, error }` zamiast rzucać, bo błąd („bon zajęty") jest tu normalną odpowiedzią.
 */
export async function rpc(fn: string, args: Record<string, unknown>): Promise<{ ok: boolean; data?: any; error?: string }> {
  const r = await fetch(`${SB_URL}/rest/v1/rpc/${fn}`, {
    method: 'POST',
    headers: { apikey: SERVICE_KEY, Authorization: `Bearer ${SERVICE_KEY}`, 'Content-Type': 'application/json' },
    body: JSON.stringify(args),
  })
  const txt = await r.text()
  let body: any = null
  try { body = txt ? JSON.parse(txt) : null } catch { /* nie-JSON zostaje w tekście */ }
  if (!r.ok) return { ok: false, error: String(body?.message || txt || r.status) }
  return { ok: true, data: body }
}

// UWAGA: żądania do Storage z wnętrza funkcji edge wymagają nagłówka `apikey`,
// sam Authorization nie wystarcza (Kong zwraca 400).
export async function storageGet(path: string): Promise<ArrayBuffer> {
  const r = await fetch(`${SB_URL}/storage/v1/object/vouchery/${path}`, {
    headers: { Authorization: `Bearer ${SERVICE_KEY}`, apikey: SERVICE_KEY },
  })
  if (!r.ok) throw new Error(`storage get ${path}: ${r.status} ${(await r.text()).slice(0, 200)}`)
  return await r.arrayBuffer()
}

export async function storagePut(path: string, body: Uint8Array, type: string) {
  const r = await fetch(`${SB_URL}/storage/v1/object/vouchery/${path}`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${SERVICE_KEY}`, apikey: SERVICE_KEY, 'Content-Type': type, 'x-upsert': 'true' },
    body,
  })
  if (!r.ok) throw new Error(`storage put ${path}: ${r.status} ${await r.text()}`)
}

export function voucherCode() {
  const chars = 'ABCDEFGHJKLMNPRSTUWXYZ23456789'
  const rnd = crypto.getRandomValues(new Uint8Array(8))
  let s = ''
  for (let i = 0; i < 8; i++) { if (i === 4) s += '-'; s += chars[rnd[i] % chars.length] }
  return `FS-${s}`
}

export const zl = (g: number) => (g / 100).toLocaleString('pl-PL', { minimumFractionDigits: 2 }) + ' zł'
export const b64 = (u8: Uint8Array) => {
  let bin = ''
  const chunk = 0x8000
  for (let i = 0; i < u8.length; i += chunk) bin += String.fromCharCode(...u8.subarray(i, i + chunk))
  return btoa(bin)
}
export const esc = (s: string) =>
  String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;')

// ---------- PDF ----------
// Layout: fractions of image size; x = text center, y = top of text, size = of height.
export const DEFAULT_LAYOUT = {
  name: { x: 0.235, y: 0.335, size: 0.085, maxW: 0.40 },
  items: { x: 0.235, y: 0.575, size: 0.048, maxW: 0.42, gap: 0.062 },
  valid: { x: 0.792, y: 0.908, size: 0.030 },
  code: { x: 0.792, y: 0.9515, size: 0.030 },
}
type Layout = typeof DEFAULT_LAYOUT

export async function makeVoucherPdf(opts: {
  template: string; recipient: string; lines: string[]; validUntil: string; code: string; layout?: Partial<Layout>
}): Promise<Uint8Array> {
  const [jpgBuf, fontSemi, fontBold] = await Promise.all([
    storageGet(opts.template),
    storageGet('assets/Oswald-SemiBold.ttf'),
    storageGet('assets/Oswald-Bold.ttf'),
  ])
  const pdf = await PDFDocument.create()
  pdf.registerFontkit(fontkit)
  const [semi, bold] = await Promise.all([pdf.embedFont(fontSemi), pdf.embedFont(fontBold)])
  const img = await pdf.embedJpg(jpgBuf)
  const SCALE = 0.25
  const W = img.width * SCALE, H = img.height * SCALE
  const page = pdf.addPage([W, H])
  page.drawImage(img, { x: 0, y: 0, width: W, height: H })

  const white = rgb(1, 1, 1)
  const L: Layout = {
    name: { ...DEFAULT_LAYOUT.name, ...(opts.layout?.name || {}) },
    items: { ...DEFAULT_LAYOUT.items, ...(opts.layout?.items || {}) },
    valid: { ...DEFAULT_LAYOUT.valid, ...(opts.layout?.valid || {}) },
    code: { ...DEFAULT_LAYOUT.code, ...(opts.layout?.code || {}) },
  }

  const fitSize = (text: string, font: typeof bold, want: number, maxW: number) => {
    let s = want
    while (s > 8 && font.widthOfTextAtSize(text, s) > maxW) s -= 1
    return s
  }
  const drawAt = (text: string, cx: number, top: number, font: typeof bold, size: number) => {
    const w = font.widthOfTextAtSize(text, size)
    page.drawText(text, { x: cx * W - w / 2, y: H - top * H - size, size, font, color: white })
  }

  const name = opts.recipient.toUpperCase()
  const nameSize = fitSize(name, bold, H * L.name.size, W * L.name.maxW)
  drawAt(name, L.name.x, L.name.y, bold, nameSize)

  let top = L.items.y
  for (const raw of opts.lines.slice(0, 5)) {
    const line = raw.toUpperCase()
    const s = fitSize(line, semi, H * L.items.size, W * L.items.maxW)
    drawAt(line, L.items.x, top, semi, s)
    top += L.items.gap
  }

  drawAt(`Ważność: ${opts.validUntil}`, L.valid.x, L.valid.y, semi, H * L.valid.size)
  drawAt(`Kod vouchera: ${opts.code}`, L.code.x, L.code.y, semi, H * L.code.size)

  return await pdf.save()
}

// ---------- maile ----------
export async function sendMail(
  to: string, subject: string, html: string,
  attachments?: { filename: string; content: string }[],
  replyTo?: string,
): Promise<{ ok: boolean; err?: string }> {
  if (!RESEND_KEY) { console.error('resend: brak RESEND_KEY'); return { ok: false, err: 'no-key' } }
  try {
    const r = await fetch('https://api.resend.com/emails', {
      method: 'POST',
      headers: { Authorization: `Bearer ${RESEND_KEY}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ from: FROM, to: [to], subject, html, attachments, ...(replyTo ? { reply_to: replyTo } : {}) }),
    })
    const txt = await r.text()
    if (!r.ok) { console.error('resend fail', r.status, txt); return { ok: false, err: `${r.status} ${txt.slice(0, 200)}` } }
    return { ok: true }
  } catch (e) {
    console.error('resend throw', e)
    return { ok: false, err: String(e) }
  }
}

export const mailShell = (inner: string) => `
<div style="margin:0;padding:0;background:#0d0d0f;font-family:Arial,Helvetica,sans-serif">
 <table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="background:#0d0d0f;padding:24px 0">
  <tr><td align="center">
   <table role="presentation" width="600" cellpadding="0" cellspacing="0" style="max-width:600px;width:100%">
    <tr><td style="background:#c8102e;height:6px;font-size:0">&nbsp;</td></tr>
    <tr><td style="background:#131316;padding:28px 36px">
      <img src="${SB_URL}/storage/v1/object/public/media/brand/logo-grey.png" alt="Fastline Supercars" width="190" style="display:block;width:190px;height:auto" />
      <div style="color:#8a8a92;font-size:11px;letter-spacing:3px;margin-top:10px">#SPORTDRIVINGEXPERIENCE</div>
    </td></tr>
    <tr><td style="background:#1a1a1e;padding:36px">${inner}</td></tr>
    <tr><td style="background:#131316;padding:20px 36px;color:#8a8a92;font-size:12px;line-height:1.7">
      rezerwacje@fastlinesupercars.pl · pon–pt 10:00–17:00<br>
      © ${new Date().getFullYear()} Fastlinesupercars.pl
    </td></tr>
    <tr><td style="background:#c8102e;height:6px;font-size:0">&nbsp;</td></tr>
   </table>
  </td></tr>
 </table>
</div>`

// ---------- realizacja opłaconego zamówienia ----------
type OrderRow = {
  id: string; number: number; status: string; total: number
  customer_name: string; customer_email: string; customer_phone?: string
  gift_for?: string; notes?: string; voucher_id?: string | null
  subtotal_grosze?: number | null; discount_grosze?: number | null
  discount_code?: string | null; discount_kind?: string | null
  discounts?: { kind: string; code: string; percent?: number; discount: number }[] | null
  invoice?: { nip: string; company: string; street: string; postal: string; city: string } | null
  items: { product_id: string; name: string; variant: string; price: number; qty: number }[]
  // strona świąteczna (migracja 009)
  campaign?: string | null; delivery?: string | null; delivery_fee?: number | null
  delivery_data?: { locker: string; address?: string; phone: string; name?: string } | null
  is_test?: boolean | null
  // Black Week (migracja 010): kod BLACK = drugi taki sam voucher gratis
  bonus_code?: string | null; bonus_for?: string | null; bonus_voucher_id?: string | null
}

/** Black Week: kod „1+1" — nie daje rabatu, tylko drugi taki sam voucher gratis. */
export const BLACK_CODE = 'BLACK'
/** Włącznik kodu BLACK — `settings.black_active`, przestawiany w panelu (zakładka Black Week). */
export async function blackActive() {
  const r = await db(`settings?key=eq.black_active&select=value`)
  return r?.[0]?.value === '1'
}

/** Kampania świąteczna — osobne szablony vouchera (`templates/swieta/<produkt>.jpg`) i świąteczne maile. */
export const CAMPAIGN = 'swieta-2026'

/** Szablon PDF: świąteczny dla kampanii (gdy jest w Storage), inaczej zwykły szablon produktu. */
async function pickTemplate(order: OrderRow, regular: string) {
  if (order.campaign !== CAMPAIGN) return regular
  const pid = order.items[0]?.product_id
  // produkt „Voucher" (dowolna kwota) nie ma własnej grafiki — dostaje Porsche, jak w zwykłym sklepie
  const path = `templates/swieta/${pid === 'voucher' ? 'porsche-911' : pid}.jpg`
  const r = await fetch(`${SB_URL}/storage/v1/object/info/vouchery/${path}`, {
    headers: { Authorization: `Bearer ${SERVICE_KEY}`, apikey: SERVICE_KEY },
  })
  return r.ok ? path : regular
}

/**
 * Wystawia voucher (kod + PDF), zapisuje go, oznacza zamówienie jako opłacone
 * i wysyła maile (klient + powiadomienie biura). Idempotentne: dla zamówienia już
 * opłaconego zwraca istniejący voucher i nic nie wysyła ponownie.
 */
export async function fulfillOrder(order: OrderRow, paidAmount?: number) {
  if (order.status === 'paid') {
    const v = order.voucher_id ? (await db(`vouchers?id=eq.${order.voucher_id}&select=code,valid_until`))?.[0] : null
    const b = order.bonus_voucher_id ? (await db(`vouchers?id=eq.${order.bonus_voucher_id}&select=code`))?.[0] : null
    return { already: true, code: v?.code as string | undefined, valid_until: v?.valid_until as string | undefined, bonus_code: b?.code as string | undefined }
  }

  // szablon vouchera = produkt pierwszej pozycji; brak szablonu → domyślny
  const prods = await db('products?select=id,name,voucher_template')
  const first = prods.find((p: { id: string }) => p.id === order.items[0].product_id)
  const regularTpl = first?.voucher_template || 'templates/alpine-a110.jpg'
  const template = await pickTemplate(order, regularTpl)
  const gift = order.campaign === CAMPAIGN
  const valid = new Date(); valid.setFullYear(valid.getFullYear() + 1)
  const validISO = valid.toISOString().slice(0, 10)
  const validPL = validISO.split('-').reverse().join('.')
  const recipient = order.gift_for || order.customer_name
  const lines = order.items.map((it) => `${it.qty > 1 ? it.qty + '× ' : ''}${it.name}${it.variant ? ' — ' + it.variant : ''}`)

  // świąteczny szablon ma ten sam układ co zwykły — bez własnego layoutu bierze layout zwykłego
  let layout: Partial<Layout> | undefined
  try {
    const tpls = await db(`voucher_templates?path=in.(${[template, regularTpl].map((x) => `"${x}"`).join(',')})&select=path,layout`)
    layout = (tpls || []).find((x: { path: string }) => x.path === template)?.layout
      || (tpls || []).find((x: { path: string }) => x.path === regularTpl)?.layout
  } catch (e) { console.error('layout fail', e) }

  /** Jeden voucher: kod + PDF w Storage + wiersz w `vouchers`. */
  const issue = async (forName: string) => {
    const code = voucherCode()
    let pdfPath = '', pdfBytes: Uint8Array | null = null
    try {
      pdfBytes = await makeVoucherPdf({ template, recipient: forName, lines, validUntil: validPL, code, layout })
      pdfPath = `pdf/${code}.pdf`
      await storagePut(pdfPath, pdfBytes, 'application/pdf')
    } catch (e) {
      // brak szablonu nie może zablokować płatności — voucher powstaje, PDF dosyłamy ręcznie
      console.error('pdf fail', e)
    }
    const [voucher] = await db('vouchers', {
      method: 'POST',
      body: JSON.stringify({
        code, order_id: order.id, recipient: forName, items_text: lines.join('\n'),
        template, pdf_path: pdfPath, valid_until: validISO, status: 'active',
      }),
    })
    return { code, pdfPath, pdfBytes, voucher }
  }

  const { code, pdfPath, pdfBytes, voucher } = await issue(recipient)
  // Black Week: drugi taki sam voucher gratis, z własnym imieniem (albo tym samym, gdy nie podano)
  const bonusFor = (order.bonus_for || '').trim() || recipient
  const bonus = order.bonus_code ? await issue(bonusFor) : null

  await db(`orders?id=eq.${order.id}`, {
    method: 'PATCH',
    body: JSON.stringify({
      status: 'paid', paid_at: new Date().toISOString(), voucher_id: voucher.id,
      ...(bonus ? { bonus_voucher_id: bonus.voucher.id } : {}),
      ...(paidAmount != null ? { paid_amount: paidAmount } : {}),
    }),
  })

  // Bony kwotowe użyte przy tym zamówieniu wypalamy dopiero teraz, gdy płatność jest pewna.
  // Funkcja SQL jest idempotentna, więc powtórka powiadomienia z Tpay niczego nie zdejmie drugi raz.
  // Błąd tutaj nie może wywrócić realizacji — zamówienie jest opłacone, voucher już wystawiony.
  if (order.discount_kind === 'voucher') {
    try {
      const red = await rpc('voucher_redeem', { p_order: order.id })   // jeden wiersz na bon
      if (!red.ok || !red.data?.length)
        console.error(`bon: #${order.number} nie wypalony (${red.error || 'brak odpowiedzi'})`)
      for (const st of red.data || []) {
        if (st.v_status !== 'redeemed' && st.v_status !== 'already')
          console.error(`bon: #${order.number} ${st.v_code || ''} nie wypalony (${st.v_status})`)
        else
          console.log(`bon: #${order.number} ${st.v_code} ${st.v_status}`)
      }
    } catch (e) {
      console.error('bon: wyjątek przy wypalaniu', e)
    }
  }

  // wiersz na każdy kod; zamówienia sprzed listy `discounts` mają jeden kod w starych kolumnach
  const discountList = order.discounts?.length ? order.discounts.filter((d) => d.kind !== 'black')
    : (order.discount_grosze || 0) > 0 ? [{ kind: order.discount_kind || 'promo', code: order.discount_code || '', discount: order.discount_grosze! }] : []
  const discountRow = discountList.map((d) => `
    <tr>
      <td style="padding:10px 0;color:#7ddc9a;font-size:14px;border-bottom:1px solid #2a2a30">${d.kind === 'voucher' ? 'Voucher' : 'Rabat'} ${esc(d.code)}${d.percent ? ` (−${d.percent}%)` : ''}</td>
      <td style="padding:10px 0;color:#7ddc9a;font-size:14px;border-bottom:1px solid #2a2a30" align="right">−${zl(d.discount)}</td>
    </tr>`).join('') + (bonus ? `
    <tr>
      <td style="padding:10px 0;color:#fff;font-size:14px;border-bottom:1px solid #2a2a30">Drugi voucher dla ${esc(bonusFor)} <span style="color:#8a8a92">· kod ${esc(order.bonus_code!)}</span></td>
      <td style="padding:10px 0;color:#fff;font-size:14px;font-weight:bold;border-bottom:1px solid #2a2a30" align="right">GRATIS</td>
    </tr>` : '')

  const itemsRows = order.items.map((it) => `
    <tr>
      <td style="padding:10px 0;color:#fff;font-size:14px;border-bottom:1px solid #2a2a30">${esc(it.name)}${it.variant ? ` <span style="color:#8a8a92">· ${esc(it.variant)}</span>` : ''} <span style="color:#8a8a92">× ${it.qty}</span></td>
      <td style="padding:10px 0;color:#fff;font-size:14px;border-bottom:1px solid #2a2a30" align="right">${zl(it.price * it.qty)}</td>
    </tr>`).join('') + ((order.delivery_fee || 0) > 0 ? `
    <tr>
      <td style="padding:10px 0;color:#fff;font-size:14px;border-bottom:1px solid #2a2a30">Wydruk vouchera + wysyłka do Paczkomatu InPost</td>
      <td style="padding:10px 0;color:#fff;font-size:14px;border-bottom:1px solid #2a2a30" align="right">${zl(order.delivery_fee!)}</td>
    </tr>` : '')

  // wysyłka wydruku do Paczkomatu (strona świąteczna)
  const dd = order.delivery === 'inpost' ? order.delivery_data : null
  const lockerLines = dd ? `Paczkomat <b style="color:#fff">${esc(dd.locker)}</b>${dd.address ? `<br>${esc(dd.address)}` : ''}<br>Odbiorca: ${esc(dd.name || order.customer_name)} · tel. ${esc(dd.phone)}` : ''
  const testBox = order.is_test ? `<div style="background:#2a1d00;border:1px solid #d4a017;color:#f3d27a;font-size:12px;letter-spacing:1px;padding:10px 14px;margin:0 0 20px">TRYB TESTOWY — zamówienie utworzone bez płatności. Ten voucher służy wyłącznie do testów.</div>` : ''

  // faktura na firmę: biuro wystawia ją ręcznie, klient widzi, na jakie dane
  const inv = order.invoice
  const nipFmt = inv ? `${inv.nip.slice(0, 3)}-${inv.nip.slice(3, 6)}-${inv.nip.slice(6, 8)}-${inv.nip.slice(8)}` : ''
  const invoiceLines = inv ? `${esc(inv.company)}<br>NIP: ${nipFmt}<br>${esc(inv.street)}, ${esc(inv.postal)} ${esc(inv.city)}` : ''

  const intro = gift ? `
    ${testBox}
    <div style="color:#d4a017;font-size:12px;letter-spacing:3px;font-weight:bold">WESOŁYCH ŚWIĄT · VOUCHER PREZENTOWY</div>
    <h1 style="color:#fff;font-size:24px;margin:10px 0 4px">Prezent gotowy, ${esc(order.customer_name.split(' ')[0])}!</h1>
    <p style="color:#b9b9c0;font-size:14px;line-height:1.7;margin:12px 0 24px">
      Zamówienie <b style="color:#fff">#${order.number}</b> ${order.is_test ? 'zostało utworzone' : 'zostało opłacone'}.
      W załączniku jest <b style="color:#fff">świąteczny voucher PDF dla ${esc(recipient)}</b> — wydrukuj go
      albo prześlij dalej i połóż pod choinką.
    </p>
    ${dd ? `<div style="border-left:3px solid #d4a017;padding:4px 0 4px 16px;margin:0 0 24px">
      <div style="color:#8a8a92;font-size:11px;letter-spacing:2px">WYDRUK W KOPERCIE — PACZKOMAT INPOST</div>
      <div style="color:#b9b9c0;font-size:14px;line-height:1.7;margin-top:6px">${lockerLines}</div>
      <div style="color:#8a8a92;font-size:12px;margin-top:6px">Wyślemy go w ciągu 2 dni roboczych — numer przesyłki przyjdzie SMS-em od InPost.</div>
    </div>` : ''}` : bonus ? `
    <div style="color:#fff;font-size:12px;letter-spacing:3px;font-weight:bold">BLACK WEEK <span style="color:#c8102e">· 1+1</span></div>
    <h1 style="color:#fff;font-size:24px;margin:10px 0 4px">Dwa vouchery, ${esc(order.customer_name.split(' ')[0])}!</h1>
    <p style="color:#b9b9c0;font-size:14px;line-height:1.7;margin:12px 0 24px">
      Twoje zamówienie <b style="color:#fff">#${order.number}</b> zostało opłacone.
      W załączniku znajdziesz <b style="color:#fff">dwa vouchery PDF</b> — drugi, taki sam,
      dostajesz gratis z kodem ${esc(order.bonus_code!)}. Każdy ma własny kod i rezerwuje się osobno.
    </p>` : `
    <div style="color:#c8102e;font-size:12px;letter-spacing:3px;font-weight:bold">POTWIERDZENIE ZAKUPU</div>
    <h1 style="color:#fff;font-size:24px;margin:10px 0 4px">Dziękujemy, ${esc(order.customer_name.split(' ')[0])}!</h1>
    <p style="color:#b9b9c0;font-size:14px;line-height:1.7;margin:12px 0 24px">
      Twoje zamówienie <b style="color:#fff">#${order.number}</b> zostało opłacone.
      W załączniku znajdziesz <b style="color:#fff">voucher PDF</b> — gotowy do wydruku lub podarowania.
    </p>`
  const html = mailShell(`${intro}
    <table role="presentation" width="100%" cellpadding="0" cellspacing="0">${itemsRows}${discountRow}
      <tr><td style="padding:14px 0;color:#8a8a92;font-size:13px;letter-spacing:1px">RAZEM</td>
      <td style="padding:14px 0;color:#fff;font-size:20px;font-weight:bold" align="right">${zl(order.total)}</td></tr>
    </table>
    <div style="background:#131316;border:1px solid #2a2a30;padding:18px 22px;margin:8px 0 24px">
      <div style="color:#8a8a92;font-size:11px;letter-spacing:2px">${bonus ? `VOUCHER 1 — DLA: ${esc(recipient.toUpperCase())}` : 'KOD VOUCHERA'}</div>
      <div style="color:#fff;font-size:26px;font-weight:bold;letter-spacing:4px;margin-top:4px">${code}</div>
      <div style="color:#8a8a92;font-size:12px;margin-top:6px">Ważny do: <span style="color:#fff">${validPL}</span></div>
    </div>
    ${bonus ? `<div style="background:#000;border:1px solid #c8102e;padding:18px 22px;margin:-12px 0 24px">
      <div style="color:#c8102e;font-size:11px;letter-spacing:2px;font-weight:bold">VOUCHER 2 GRATIS — DLA: ${esc(bonusFor.toUpperCase())}</div>
      <div style="color:#fff;font-size:26px;font-weight:bold;letter-spacing:4px;margin-top:4px">${bonus.code}</div>
      <div style="color:#8a8a92;font-size:12px;margin-top:6px">Ważny do: <span style="color:#fff">${validPL}</span></div>
    </div>` : ''}
    ${inv ? `<div style="border-left:3px solid #c8102e;padding:4px 0 4px 16px;margin:0 0 24px">
      <div style="color:#8a8a92;font-size:11px;letter-spacing:2px">FAKTURA VAT NA DANE</div>
      <div style="color:#fff;font-size:14px;line-height:1.7;margin-top:6px">${invoiceLines}</div>
      <div style="color:#8a8a92;font-size:12px;margin-top:6px">Fakturę wyślemy osobno na ten adres e-mail.</div>
    </div>` : ''}
    <p style="color:#b9b9c0;font-size:14px;line-height:1.7">Następny krok — zarezerwuj termin przejazdu:</p>
    <a href="${SITE}/kalendarz" style="display:inline-block;background:#c8102e;color:#fff;text-decoration:none;font-weight:bold;letter-spacing:2px;font-size:14px;padding:14px 34px">ZAREZERWUJ TERMIN</a>
  `)

  const atts = [
    ...(pdfBytes ? [{ filename: `Voucher-${code}.pdf`, content: b64(pdfBytes) }] : []),
    ...(bonus?.pdfBytes ? [{ filename: `Voucher-GRATIS-${bonus.code}.pdf`, content: b64(bonus.pdfBytes) }] : []),
  ]
  const attachments = atts.length ? atts : undefined
  const pdfMissing = !pdfPath || (!!bonus && !bonus.pdfPath)
  const subject = gift
    ? `${order.is_test ? '[TEST] ' : ''}Voucher świąteczny dla ${recipient} — ${code}`
    : bonus ? `Vouchery ${code} + ${bonus.code} (1+1) — potwierdzenie zakupu #${order.number}`
    : `Voucher ${code} — potwierdzenie zakupu #${order.number}`
  const sent = await sendMail(order.customer_email, subject, html, attachments)

  // tryb testowy strony świątecznej: mail tylko do kupującego, biuro nic nie dostaje
  if (order.is_test) return { already: false, code, bonus_code: bonus?.code, valid_until: validISO, mail_sent: sent.ok, pdf: !pdfMissing }

  // Powiadomienie biura o zakupie — na adresy z panelu → Ustawienia, ze wszystkim, co wiemy.
  // Voucher jest już wystawiony, więc błąd tutaj nie może wywrócić realizacji.
  try {
    const o = (await db(`orders?id=eq.${order.id}&select=*`))?.[0] || order   // świeży wiersz: data i sposób płatności
    const when = (d?: string | null) => d ? new Date(d).toLocaleString('pl-PL', { timeZone: 'Europe/Warsaw', dateStyle: 'short', timeStyle: 'short' }) : ''
    const rows = (list: [string, string | null | undefined | false][]) => `<table role="presentation" width="100%" cellpadding="0" cellspacing="0">${list
      .filter(([, v]) => v).map(([k, v]) => `<tr>
        <td width="170" valign="top" style="padding:6px 12px 6px 0;color:#8a8a92;font-size:14px;line-height:1.5">${k}</td>
        <td valign="top" style="padding:6px 0;color:#fff;font-size:14px;line-height:1.5">${v}</td></tr>`).join('')}</table>`
    const head = (t: string) => `<h2 style="color:#fff;font-size:16px;margin:28px 0 8px">${t}</h2>`
    const link = (href: string, t: string) => `<a href="${esc(href)}" style="color:#fff">${esc(t)}</a>`
    const alert = (t: string) => `<div style="background:#3a1114;border:1px solid #ff6b6b;color:#ffb3b3;font-size:14px;line-height:1.5;padding:12px 16px;margin:0 0 16px">${t}</div>`
    const method = ({ tpay: 'Tpay (online)', voucher: 'W całości kodem / bonem' } as Record<string, string>)[o.payment_method] || o.payment_method || ''

    const officeHtml = mailShell(`
      <h1 style="color:#fff;font-size:22px;margin:0 0 16px">${gift ? 'Voucher świąteczny' : 'Nowe zamówienie'} #${order.number} — ${zl(order.total)}</h1>
      ${sent.ok ? '' : alert('E-mail z voucherem do klienta nie został wysłany. Prześlij klientowi voucher z załącznika.')}
      ${pdfMissing ? alert('Nie udało się wygenerować PDF. Voucher trzeba przygotować i wysłać ręcznie.') : ''}
      ${dd ? alert(`<b>Do wysłania: wydruk do Paczkomatu InPost</b><br>${lockerLines}<br>Po nadaniu wpisz numer przesyłki w panelu → Święta.`) : ''}
      ${inv ? alert(`<b>Klient prosi o fakturę VAT</b><br>${invoiceLines}`) : ''}
      ${head('Klient')}
      ${rows([
        ['Imię i nazwisko', `<b>${esc(order.customer_name)}</b>`],
        ['E-mail', link(`mailto:${order.customer_email}`, order.customer_email)],
        ['Telefon', order.customer_phone ? link(`tel:${order.customer_phone.replace(/[^+\d]/g, '')}`, order.customer_phone) : 'nie podano'],
      ])}
      ${head('Zakup')}
      <table role="presentation" width="100%" cellpadding="0" cellspacing="0">${itemsRows}${discountRow}
        <tr><td style="padding:12px 0;color:#8a8a92;font-size:14px">Razem</td>
        <td style="padding:12px 0;color:#fff;font-size:18px;font-weight:bold" align="right">${zl(order.total)}</td></tr>
      </table>
      ${head('Voucher')}
      ${rows([
        ['Dla kogo', `<b>${esc(recipient)}</b>${order.gift_for ? ' (prezent)' : ''}`],
        ['Kod', `<b>${code}</b>`],
        ['Drugi voucher (gratis)', bonus && `<b>${bonus.code}</b> dla ${esc(bonusFor)}`],
        ['Ważny do', validPL],
        ['Dostawa', dd ? 'E-mail + wydruk do Paczkomatu InPost' : 'E-mail (PDF)'],
      ])}
      ${head('Płatność')}
      ${rows([
        ['Sposób', esc(method)],
        ['Wpłacono', paidAmount != null && zl(paidAmount)],
        ['Transakcja Tpay', o.tpay_title && esc(o.tpay_title)],
        ['Zamówiono', when(o.created_at)],
        ['Opłacono', when(o.paid_at)],
        ['Źródło', gift ? 'Strona świąteczna (/swieta-2026)' : 'Sklep'],
        ['Uwagi', order.notes && esc(order.notes)],
        ['ID zamówienia', order.id],
      ])}
      <a href="${SITE}/admin" style="display:inline-block;background:#c8102e;color:#fff;text-decoration:none;font-weight:bold;font-size:14px;padding:13px 28px;margin-top:26px">Otwórz panel</a>`)

    const what = order.items.map((it) => `${it.qty > 1 ? it.qty + '× ' : ''}${it.name}`).join(', ')
    const res = await sendOffice(await officeEmails(), {
      subject: `${dd ? 'DO WYSŁANIA — INPOST — ' : ''}${gift ? 'Voucher świąteczny' : 'Nowe zamówienie'} #${order.number} — ${order.customer_name}, ${what} (${zl(order.total)})${bonus ? ' — BLACK 1+1' : ''}${inv ? ' — FAKTURA' : ''}`.replace(/[\r\n]+/g, ' '),
      html: officeHtml, attachments, replyTo: order.customer_email,
    })
    console.log(`office: #${order.number} → ${res.map((r) => `${r.email} ${r.ok ? r.id : 'BŁĄD'}`).join(', ')}`)
  } catch (e) { console.error(`office: #${order.number} powiadomienie nie wyszło`, e) }

  return { already: false, code, bonus_code: bonus?.code, valid_until: validISO, mail_sent: sent.ok, pdf: !pdfMissing }
}
