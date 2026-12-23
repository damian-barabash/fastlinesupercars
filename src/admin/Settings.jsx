import { useEffect, useState } from 'react'
import { adminApi } from '../lib/api.js'

// Ustawienia: kto dostaje e-mail o każdym zakupie (settings.order_notify_emails).
// Test pokazuje prawdziwy wynik doręczenia z Resend, a nie samo „wysłano".

const RESULT = {
  delivered: ['is-paid', 'doręczony'],
  bounced: ['is-cancelled', 'odrzucony'],
  suppressed: ['is-cancelled', 'zablokowany'],
  failed: ['is-cancelled', 'nie wysłano'],
  complained: ['is-cancelled', 'oznaczony jako spam'],
}

export default function Settings() {
  const [rows, setRows] = useState(null)
  const [add, setAdd] = useState('')
  const [busy, setBusy] = useState('')
  const [tests, setTests] = useState({})
  const [msg, setMsg] = useState('')
  const [err, setErr] = useState('')

  const load = () => adminApi('notify.get').then((r) => setRows(r.rows)).catch((e) => setErr(e.message))
  useEffect(() => { load() }, [])

  const save = async (emails, done) => {
    setBusy('save'); setErr(''); setMsg('')
    try {
      await adminApi('notify.set', { emails })
      await load()
      setMsg(done)
      return true
    } catch (e) { setErr(e.message); return false } finally { setBusy('') }
  }

  const onAdd = async (e) => {
    e.preventDefault()
    const v = add.trim().toLowerCase()
    if (!v) return
    if (rows.some((r) => r.email === v)) { setMsg(''); setErr('Ten adres jest już na liście'); return }
    if (await save([...rows.map((r) => r.email), v], `Dodano ${v}`)) setAdd('')
  }

  const remove = (email) => {
    if (!confirm(`Usunąć ${email}? Ta osoba przestanie dostawać informacje o zakupach.`)) return
    save(rows.filter((r) => r.email !== email).map((r) => r.email), `Usunięto ${email}`)
  }

  const test = async (email) => {
    setBusy(email); setErr(''); setMsg('')
    try {
      const r = await adminApi('notify.test', { email })
      setTests((t) => ({ ...t, [email]: r }))
      await load()
    } catch (e) { setErr(e.message) } finally { setBusy('') }
  }

  return (
    <div>
      <h2 className="adm-h">Ustawienia</h2>
      <div className="adm-card">
        <h3 className="adm-card-title">Powiadomienia o zakupach</h3>
        <p className="adm-muted adm-notify-lead">
          Po każdym opłaconym zamówieniu na te adresy przychodzi e-mail z danymi klienta, zakupem, płatnością i voucherem PDF.
        </p>
        {msg && <p className="adm-spam-ok">{msg}</p>}
        {err && <p className="adm-err" style={{ marginBottom: 12 }}>{err}</p>}
        {rows === null && !err && <p className="adm-muted">Ładowanie…</p>}
        <ul className="adm-notify">
          {rows?.map(({ email, blocked_since }) => {
            const t = tests[email]
            const [cls, label] = t ? (RESULT[t.event] || ['is-pending', 'wysłany, czeka na doręczenie']) : []
            return (
              <li key={email}>
                <div className="adm-notify-main">
                  <b>{email}</b>
                  {t && <span className={`adm-badge ${cls}`}>Test: {label}</span>}
                  {!t && blocked_since && <span className="adm-badge is-cancelled">Skrzynka odrzuca pocztę</span>}
                  {t?.reason && <div className="adm-muted adm-notify-why">{t.reason}</div>}
                  {!t && blocked_since && <div className="adm-muted adm-notify-why">Wyślij test, żeby odblokować adres i sprawdzić go ponownie.</div>}
                </div>
                <div className="adm-notify-actions">
                  <button type="button" className="adm-btn-sec" disabled={!!busy} onClick={() => test(email)}>{busy === email ? 'Sprawdzam…' : 'Wyślij test'}</button>
                  <button type="button" className="adm-btn-sec adm-btn-danger" disabled={!!busy || rows.length < 2}
                    title={rows.length < 2 ? 'Zostaw co najmniej jeden adres' : undefined} onClick={() => remove(email)}>Usuń</button>
                </div>
              </li>
            )
          })}
        </ul>
        {rows && (
          <form className="adm-notify-add" onSubmit={onAdd}>
            <div className="field">
              <label htmlFor="notify-add">Nowy adres</label>
              <input id="notify-add" type="email" value={add} placeholder="imie@firma.pl" onChange={(e) => setAdd(e.target.value)} />
            </div>
            <button className="btn btn-red" disabled={!!busy || !add.trim()}>{busy === 'save' ? 'Zapisywanie…' : 'Dodaj'}</button>
          </form>
        )}
      </div>
    </div>
  )
}
