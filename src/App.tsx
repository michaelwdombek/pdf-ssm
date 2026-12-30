import { useEffect, useState, type FormEvent } from 'react'
import { api, message } from './api'
import { DocumentPage } from './DocumentPage'
import { Import } from './Import'
import { Library } from './Library'
import { StampEditor } from './StampEditor'

function Login({ onDone }: { onDone: (name: string) => void }) {
  const [name, setName] = useState(localStorage.getItem('name') ?? '')
  const [password, setPassword] = useState('')
  const [error, setError] = useState('')

  async function submit(event: FormEvent) {
    event.preventDefault()
    try {
      const me = await api<{ name: string }>('POST', '/login', { name, password })
      localStorage.setItem('name', me.name)
      onDone(me.name)
    } catch (problem) {
      setError(message(problem))
    }
  }

  return (
    <form className="login card" onSubmit={submit}>
      <h1>Dokumente</h1>
      <label>
        Dein Name
        <input value={name} onChange={event => setName(event.target.value)} autoComplete="name" maxLength={40} required />
      </label>
      <label>
        Passwort
        <input type="password" value={password} onChange={event => setPassword(event.target.value)} autoComplete="current-password" required />
      </label>
      {error && <p className="error" role="alert">{error}</p>}
      <button className="primary big">Anmelden</button>
    </form>
  )
}

export function App() {
  const [name, setName] = useState<string | null>()
  const [path, setPath] = useState(location.hash.slice(1))

  useEffect(() => {
    api<{ name: string }>('GET', '/me').then(me => setName(me.name), () => setName(null))
    const moved = () => {
      setPath(location.hash.slice(1))
      window.scrollTo(0, 0)
    }
    const loggedOut = () => setName(null)
    window.addEventListener('hashchange', moved)
    window.addEventListener('logged-out', loggedOut)
    return () => {
      window.removeEventListener('hashchange', moved)
      window.removeEventListener('logged-out', loggedOut)
    }
  }, [])

  if (name === undefined) return null
  if (name === null) return <Login onDone={setName} />

  const [, id, action] = /^\/(\d+)(\/stempeln)?$/.exec(path) ?? []
  return (
    <>
      <header className="top">
        <a href="#" className="home">Dokumente</a>
        <span className="grow" />
        <span className="muted">{name}</span>
        <button onClick={() => api('POST', '/logout').finally(() => setName(null))}>Abmelden</button>
      </header>
      <main>
        {path === '/import' ? <Import /> : id && action ? <StampEditor key={id} id={Number(id)} /> : id ? <DocumentPage key={id} id={Number(id)} /> : <Library />}
      </main>
    </>
  )
}
