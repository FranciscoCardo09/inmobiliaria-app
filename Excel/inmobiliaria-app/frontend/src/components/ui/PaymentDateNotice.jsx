import { getLocalToday } from './DateInput'

// Aviso bajo el campo "Fecha de pago" de los modales de cobro.
//  - Si la vista previa de mora falló (p. ej. fecha más allá del tope de días futuros), muestra
//    el error del backend: antes el modal caía a mora $0 sin avisar y el total no se movía.
//  - Si la fecha es posterior a hoy, aclara que el total incluye la mora proyectada a esa fecha.
export default function PaymentDateNotice({ paymentDate, error }) {
  if (error) {
    return (
      <div className="text-xs text-error mt-1">
        {error.response?.data?.message || 'No se pudo calcular la mora para esa fecha'}
      </div>
    )
  }
  if (paymentDate && paymentDate > getLocalToday()) {
    const [y, m, d] = paymentDate.split('-')
    return (
      <div className="text-xs text-warning mt-1">
        Fecha futura: el total incluye la mora proyectada al {d}/{m}/{y}.
      </div>
    )
  }
  return null
}
