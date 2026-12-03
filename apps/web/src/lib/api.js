import axios from 'axios'

const api = axios.create({
  baseURL: process.env.NEXT_PUBLIC_API_URL ?? 'http://localhost:3001/api/v1',
})

api.interceptors.request.use((config) => {
  if (typeof window !== 'undefined') {
    const token = localStorage.getItem('kubo_token')
    if (token) config.headers.Authorization = `Bearer ${token}`
  }
  return config
})

api.interceptors.response.use(
  (res) => res,
  (err) => {
    // Sesión vencida o inválida → volver al login. Pero NO si el 401 viene del
    // propio login (credenciales incorrectas): ahí la pantalla debe mostrar el
    // error sin recargarse. Tampoco si ya estamos en /login.
    const url = err.config?.url ?? ''
    const esLogin = url.startsWith('/auth/login') || url.startsWith('/auth/register')
    if (err.response?.status === 401 && typeof window !== 'undefined' && !esLogin) {
      localStorage.removeItem('kubo_token')
      document.cookie = 'kubo_token=; path=/; max-age=0'
      if (!window.location.pathname.startsWith('/login')) window.location.href = '/login'
    }
    return Promise.reject(err)
  }
)

export default api
