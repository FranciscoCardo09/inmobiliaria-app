// Debt Payment Modal - Pay open debts
import { useState, useEffect, useMemo } from 'react'
import { useNavigate } from 'react-router-dom'
import Modal from './ui/Modal'
import Button from './ui/Button'
import BulkDebtPaymentModal from './BulkDebtPaymentModal'
import {
  CurrencyDollarIcon,
  ExclamationTriangleIcon,
  ClockIcon,
  TrashIcon,
  NoSymbolIcon,
  CheckCircleIcon,
  EnvelopeIcon,
  PhoneIcon,
} from '@heroicons/react/24/outline'
import DateInput, { getLocalToday } from './ui/DateInput'
import PaymentDateNotice from './ui/PaymentDateNotice'
import { useDebtPunitoryPreview, useDebts, useDebt, useCanPayCurrentMonth } from '../hooks/useDebts'
import { useNotifications } from '../hooks/useNotifications'
import api from '../services/api'
import toast from 'react-hot-toast'
import { selectBulkDebts } from '../utils/bulkDebtAllocation'

const formatCurrency = (amount) => {
  if (!amount && amount !== 0) return '$0'
  return `$${Math.round(amount).toLocaleString('es-AR')}`
}

const formatInputCurrency = (value) => {
  if (value === '' || value === null || value === undefined) return ''
  const num = typeof value === 'string' ? parseFloat(value) : value
  if (isNaN(num)) return ''
  return '$' + Math.round(num).toLocaleString('es-AR')
}

// Centavos exactos para comparar montos (evita falsos positivos por flotantes).
const round2Money = (n) => Math.round(n * 100) / 100

const formatDateLocal = (dateStr) => {
  if (!dateStr) return '-'
  const d = new Date(dateStr)
  const day = String(d.getUTCDate()).padStart(2, '0')
  const month = String(d.getUTCMonth() + 1).padStart(2, '0')
  const year = d.getUTCFullYear()
  return `${day}/${month}/${year}`
}

export default function DebtPaymentModal({ debt: debtProp, groupId, onPay, isPaying, onClose }) {
  const today = getLocalToday()
  const navigate = useNavigate()

  const [paymentDate, setPaymentDate] = useState(today)
  const [amount, setAmount] = useState('')
  const [displayAmount, setDisplayAmount] = useState('')
  const [paymentMethod, setPaymentMethod] = useState('EFECTIVO')
  const [generateReceipt, setGenerateReceipt] = useState(true)
  const [forgivePunitorios, setForgivePunitorios] = useState(false)
  const [observations, setObservations] = useState('')
  const [cancelingPaymentId, setCancelingPaymentId] = useState(null)
  const [paymentSuccess, setPaymentSuccess] = useState(null) // { transactionId }
  const [showBulkModal, setShowBulkModal] = useState(false)

  const { sendCashReceipt } = useNotifications(groupId)

  // Fetch fresh debt data from the server (auto-updates after payments)
  const { data: freshDebt } = useDebt(groupId, debtProp?.id)
  const debt = freshDebt || debtProp

  // Chronological order: only the oldest unpaid period of the chain can be paid
  const { data: orderCheck } = useCanPayCurrentMonth(
    groupId,
    debt?.contractId || debt?.contract?.id,
    { periodMonth: debt?.periodMonth, periodYear: debt?.periodYear }
  )
  const isBlocked = orderCheck && !orderCheck.canPay
  const blocker = orderCheck?.blockingPeriod

  // Recalculate punitorios when date changes
  const { data: preview, error: previewError, isPending: isPreviewPending } = useDebtPunitoryPreview(groupId, debt?.id, paymentDate)
  const { cancelPayment, isCancelingPayment, payDebtsBulk, isPayingBulk } = useDebts(groupId)

  // "Pagar varias": qué deudas entran (prefijo contiguo; ver utils/bulkDebtAllocation).
  const bulkDebts = useMemo(
    () => selectBulkDebts({ openDebts: orderCheck?.debts, debt, isBlocked, blocker }),
    [orderCheck, debt, isBlocked, blocker]
  )
  const canPayBulk = bulkDebts.length > 0

  // Use preview data when available, fallback to enriched debt data from backend
  // unpaidServices ya viene NETO de IVA (calculateDebtPunitory lo desglosa en el
  // backend); `iva` es la línea separada, para no mezclarla con "Servicios impagos"
  // y evitar la confusión reportada por el usuario (2026-07-16).
  const unpaidServices = preview?.remainingServices ?? (debt?.remainingServices ?? debt?.unpaidServicesAmount ?? 0)
  const iva = preview?.iva ?? (debt?.iva || 0)
  const unpaidRent = preview?.remainingRent ?? Math.max((debt?.remainingDebt || 0) - unpaidServices - iva, 0)
  const totalPunitory = preview?.amount ?? (debt?.liveAccumulatedPunitory || 0)
  const punitoryDays = preview?.days ?? (debt?.livePunitoryDays || 0)
  const totalToPayRaw = preview?.totalToPay ?? (debt?.liveCurrentTotal || 0)
  const punitoryFrom = preview?.fromDate ?? debt?.punitoryFromDate
  const punitoryTo = preview?.toDate ?? debt?.punitoryToDate

  const totalToPay = forgivePunitorios ? Math.max(0, totalToPayRaw - totalPunitory) : totalToPayRaw

  // El saldo a favor (appliedCredit) ya viene restado del total por el backend
  // (una sola vez, al calcular remainingDebt/totalToPay). Acá NO se resta de
  // nuevo: se deriva como la diferencia entre los conceptos brutos y el total
  // neto, solo para mostrarlo como fila informativa. Así el desglose siempre
  // cierra exacto y es imposible contarlo dos veces.
  const creditApplied = Math.max(0, (unpaidServices + iva + unpaidRent + totalPunitory) - totalToPay)
  // appliedCredit es fijo en la deuda (no se decrementa pago a pago), así que
  // en el 2do pago (y siguientes) esta misma diferencia vuelve a aparecer.
  // No es un descuento nuevo: aclaramos que ya se aplicó antes (mismo patrón
  // que "previousBalance" en registerPayment/paymentTransactionService.js).
  const creditAlreadyUsed = (debt?.amountPaid || 0) > 0 || (debt?.payments?.length || 0) > 0

  // Default amount to total
  useEffect(() => {
    const rounded = Math.round(totalToPay)
    setAmount(rounded)
    setDisplayAmount(formatInputCurrency(rounded))
  }, [totalToPay])

  // Auto-generate receipt for cash payments
  useEffect(() => {
    setGenerateReceipt(paymentMethod === 'EFECTIVO')
  }, [paymentMethod])

  const handleSubmit = async () => {
    if (!amount || amount <= 0) return

    try {
      const result = await onPay({
        debtId: debt.id,
        amount: amount,
        paymentDate,
        paymentMethod,
        observations: observations || undefined,
        forgivePunitorios,
        // Cotización que vio el operador: si el total cambió al cobrar, el backend rechaza (409).
        // Sin preview (fallback a liveCurrentTotal) no se envía, para no comparar contra "hoy".
        expectedTotal: preview ? totalToPay : undefined,
      })

      // Auto-download receipt PDF for cash payments
      if (paymentMethod === 'EFECTIVO' && generateReceipt) {
        try {
          const txId = result?.transaction?.id || ''
          const tenantName = debt?.contract?.tenant?.name || 'recibo'
          const response = await api.get(
            `/groups/${groupId}/reports/pago-efectivo/pdf?monthlyRecordId=${debt.monthlyRecordId}${txId ? `&transactionId=${txId}` : ''}`,
            { responseType: 'blob' }
          )
          const blob = new Blob([response.data], { type: 'application/pdf' })
          const url = window.URL.createObjectURL(blob)
          const link = document.createElement('a')
          link.href = url
          link.download = `recibo-${tenantName.toLowerCase().replace(/\s/g, '-')}.pdf`
          document.body.appendChild(link)
          link.click()
          document.body.removeChild(link)
          window.URL.revokeObjectURL(url)
          toast.success('Recibo descargado')
        } catch (pdfErr) {
          console.error('Error descargando recibo:', pdfErr)
          toast.error('Pago registrado pero no se pudo descargar el recibo')
        }
      }

      setPaymentSuccess({ transactionId: result?.transaction?.id })
    } catch (e) {
      // Error handled by hook
    }
  }

  const handleSendReceipt = async (channel) => {
    if (!paymentSuccess?.transactionId) return
    try {
      await sendCashReceipt.mutateAsync({
        transactionId: paymentSuccess.transactionId,
        channels: [channel],
      })
    } catch (e) {
      // Error handled by hook
    }
  }

  const handleCancelPayment = async (paymentId) => {
    if (!window.confirm('¿Está seguro que desea anular este pago? Se revertirán los cambios en la deuda.')) {
      return
    }

    try {
      setCancelingPaymentId(paymentId)
      await cancelPayment({ debtId: debt.id, paymentId })
      // No cerrar el modal - los datos se actualizarán automáticamente
      // y el usuario podrá ver el siguiente pago disponible para anular
    } catch (e) {
      // Error handled by hook
    } finally {
      setCancelingPaymentId(null)
    }
  }

  const parsedAmount = typeof amount === 'number' ? amount : (parseFloat(amount) || 0)
  // Considerar pago completo si la diferencia es menor a $1 (tolerancia por redondeo)
  const difference = totalToPay - parsedAmount
  const isPartial = parsedAmount > 0 && difference > 1
  // Pago de más (p. ej. $600.000 sobre una cotización de $599.980,17): el excedente queda como
  // saldo a favor del mes siguiente. Caso Molina sep-2026. Se avisa, no se bloquea.
  const overpayAmount = parsedAmount > 0 ? round2Money(parsedAmount - totalToPay) : 0
  const isOverpay = overpayAmount > 1

  // Reemplaza este modal por el de pago múltiple (mismo patrón que PaymentRegistrationModal).
  if (showBulkModal) {
    return (
      <BulkDebtPaymentModal
        debts={bulkDebts}
        groupId={groupId}
        contextRecord={{ contract: debt?.contract }}
        onPay={payDebtsBulk}
        isPaying={isPayingBulk}
        onClose={() => {
          setShowBulkModal(false)
          onClose()
        }}
      />
    )
  }

  return (
    <Modal isOpen={true} onClose={onClose} title={paymentSuccess ? "Pago Registrado" : "Pagar Deuda"} size="lg">
      <div className="space-y-4">
        {/* Success State - Send Receipt */}
        {paymentSuccess && (
          <>
            <div className="text-center py-4">
              <CheckCircleIcon className="w-12 h-12 text-success mx-auto mb-2" />
              <h3 className="text-lg font-bold text-success">Pago registrado</h3>
              <p className="text-sm text-base-content/60 mt-1">
                {debt?.contract?.tenant?.name} — {debt?.contract?.property?.address}
              </p>
            </div>

            <div className="bg-base-200 rounded-lg p-4 space-y-3">
              <p className="text-sm font-medium text-center">Enviar recibo al inquilino</p>
              <div className="flex gap-3 justify-center">
                <Button
                  size="sm"
                  variant="primary"
                  className="gap-1"
                  loading={sendCashReceipt.isPending}
                  onClick={() => handleSendReceipt('EMAIL')}
                  disabled={!debt?.contract?.tenant?.email}
                  title={!debt?.contract?.tenant?.email ? 'Sin email registrado' : ''}
                >
                  <EnvelopeIcon className="w-4 h-4" />
                  Email
                </Button>
                <Button
                  size="sm"
                  variant="primary"
                  className="gap-1"
                  loading={sendCashReceipt.isPending}
                  onClick={() => handleSendReceipt('WHATSAPP')}
                  disabled={!debt?.contract?.tenant?.phone}
                  title={!debt?.contract?.tenant?.phone ? 'Sin teléfono registrado' : ''}
                >
                  <PhoneIcon className="w-4 h-4" />
                  WhatsApp
                </Button>
              </div>
              {(!debt?.contract?.tenant?.email && !debt?.contract?.tenant?.phone) && (
                <p className="text-xs text-warning text-center">
                  El inquilino no tiene email ni teléfono registrado
                </p>
              )}
            </div>

            <div className="modal-action">
              <Button variant="ghost" size="sm" onClick={onClose}>
                Cerrar
              </Button>
            </div>
          </>
        )}

        {/* Form (hidden on success) */}
        {!paymentSuccess && <>
        {/* Debt Info */}
        <div className="bg-error/5 border border-error/20 rounded-lg p-4">
          <div className="flex items-center gap-2 mb-3">
            <ExclamationTriangleIcon className="w-5 h-5 text-error" />
            <span className="font-bold text-error">Deuda: {debt?.periodLabel}</span>
          </div>
          <div className="grid grid-cols-2 gap-2 text-sm">
            <div>
              <span className="text-base-content/60">Inquilino</span>
              <div className="font-semibold">{debt?.contract?.tenant?.name}</div>
            </div>
            <div>
              <span className="text-base-content/60">Propiedad</span>
              <div className="font-semibold">{debt?.contract?.property?.address}</div>
            </div>
          </div>
        </div>

        {/* ORDER BLOCK */}
        {isBlocked && (
          <div className="bg-error/10 border-2 border-error/30 rounded-lg p-4">
            <div className="flex items-center gap-2 mb-3">
              <NoSymbolIcon className="w-6 h-6 text-error" />
              <span className="font-bold text-error text-lg">BLOQUEADO</span>
            </div>
            <p className="text-sm mb-3">
              Primero debe pagar <span className="font-semibold">{blocker?.periodLabel}</span> (el período impago más antiguo) antes de {debt?.periodLabel}.
            </p>
            <Button
              variant="error"
              size="sm"
              className="w-full"
              onClick={() => {
                onClose()
                if (blocker?.periodMonth && blocker?.periodYear) {
                  navigate(`/monthly-control?month=${blocker.periodMonth}&year=${blocker.periodYear}`)
                } else {
                  navigate('/monthly-control')
                }
              }}
            >
              <ExclamationTriangleIcon className="w-4 h-4" />
              Ir a pagar {blocker?.periodLabel || 'el período anterior'}
            </Button>
            {canPayBulk && (
              <Button
                variant="outline"
                size="sm"
                className="w-full mt-2"
                onClick={() => setShowBulkModal(true)}
              >
                <CurrencyDollarIcon className="w-4 h-4" />
                Pagar varios meses juntos ({bulkDebts.length})
              </Button>
            )}
          </div>
        )}

        {/* Breakdown + Form (hidden if blocked) */}
        {!isBlocked && <>
        {canPayBulk && !paymentSuccess && (
          <div className="flex items-center justify-between gap-2 bg-warning/10 border border-warning/30 rounded-lg px-3 py-2 text-sm">
            <span>El inquilino adeuda {bulkDebts.length} meses.</span>
            <Button variant="outline" size="sm" onClick={() => setShowBulkModal(true)}>
              <CurrencyDollarIcon className="w-4 h-4" />
              Pagar varios meses juntos
            </Button>
          </div>
        )}
        <div className="bg-base-100 border border-base-300 rounded-lg p-4">
          <h3 className="font-semibold text-sm mb-3">Desglose</h3>
          <div className="space-y-1 text-sm">
            {unpaidServices > 0 && (
              <div className="flex justify-between">
                <span>Servicios impagos</span>
                <span className="font-mono">{formatCurrency(unpaidServices)}</span>
              </div>
            )}
            {iva > 0 && (
              <div className="flex justify-between">
                <span>IVA</span>
                <span className="font-mono">{formatCurrency(iva)}</span>
              </div>
            )}
            <div className="flex justify-between font-medium">
              <span>Alquiler impago</span>
              <span className="font-mono">{formatCurrency(unpaidRent)}</span>
            </div>

            {totalPunitory > 0 && (
              <div className="flex justify-between text-error">
                <span>
                  Punitorios
                  {punitoryDays > 0 && !forgivePunitorios && (
                    <span className="text-xs text-base-content/50 ml-1">
                      ({punitoryDays} días al {(debt?.punitoryPercent * 100).toFixed(1)}% diario)
                    </span>
                  )}
                  {forgivePunitorios && (
                    <span className="text-xs text-success ml-1">(Condonados)</span>
                  )}
                </span>
                <span className={`font-mono ${!forgivePunitorios ? 'text-error' : ''}`}>
                  {forgivePunitorios ? '$0' : formatCurrency(totalPunitory)}
                </span>
              </div>
            )}
            {totalPunitory > 0 && punitoryFrom && punitoryTo && !forgivePunitorios && (
              <div className="flex items-center gap-1 text-xs text-base-content/60">
                <ClockIcon className="w-3.5 h-3.5" />
                <span>
                  Desde <span className="font-semibold">{formatDateLocal(punitoryFrom)}</span> hasta <span className="font-semibold">{formatDateLocal(punitoryTo)}</span>
                </span>
              </div>
            )}

            {creditApplied > 0 && (
              <div className="flex justify-between text-success">
                <span>
                  Saldo a favor aplicado
                  {creditAlreadyUsed && (
                    <span className="text-xs text-base-content/50 ml-1">
                      (ya aplicado en un pago anterior de esta deuda)
                    </span>
                  )}
                </span>
                <span className="font-mono text-success">-{formatCurrency(creditApplied)}</span>
              </div>
            )}

            <div className="divider my-1"></div>

            <div className="flex justify-between text-lg font-bold">
              <span>TOTAL A PAGAR</span>
              <span className="font-mono text-error">{formatCurrency(totalToPay)}</span>
            </div>
          </div>
        </div>

        {/* Payment history */}
        {debt?.payments?.length > 0 && (
          <div className="bg-base-200/50 rounded-lg p-3">
            <h4 className="text-xs font-semibold mb-2 uppercase tracking-wide text-base-content/60">
              Pagos anteriores
            </h4>
            {debt.payments.map((p, idx) => {
              const isLastPayment = idx === debt.payments.length - 1
              return (
                <div key={p.id} className="flex justify-between items-center text-xs py-1 group hover:bg-base-300/30 px-2 rounded">
                  <span>{formatDateLocal(p.paymentDate)} — {p.paymentMethod || 'Efectivo'}</span>
                  <div className="flex items-center gap-2">
                    <span className="font-mono text-success">{formatCurrency(p.amount)}</span>
                    {isLastPayment && (
                      <button
                        type="button"
                        disabled={isCancelingPayment && cancelingPaymentId === p.id}
                        onClick={() => handleCancelPayment(p.id)}
                        className="opacity-0 group-hover:opacity-100 transition-opacity p-1 hover:bg-error/20 rounded text-error disabled:opacity-50"
                        title="Anular este pago (solo el último)"
                      >
                        {isCancelingPayment && cancelingPaymentId === p.id ? (
                          <div className="loading loading-spinner loading-xs"></div>
                        ) : (
                          <TrashIcon className="w-3.5 h-3.5" />
                        )}
                      </button>
                    )}
                  </div>
                </div>
              )
            })}
          </div>
        )}

        {/* Form */}
        <div className="grid grid-cols-2 gap-4">
          <div className="form-control">
            <label className="label">
              <span className="label-text text-sm font-medium">
                Fecha de pago
              </span>
            </label>
            <DateInput
              className="input-sm"
              value={paymentDate}
              onChange={setPaymentDate}
            />
            <PaymentDateNotice paymentDate={paymentDate} error={previewError} />
          </div>

          <div className="form-control">
            <label className="label">
              <span className="label-text text-sm font-medium">
                <CurrencyDollarIcon className="w-4 h-4 inline mr-1" />
                Monto a pagar
              </span>
            </label>
            <input
              type="text"
              inputMode="numeric"
              className={`input input-bordered input-sm ${isPartial ? 'input-warning' : ''}`}
              value={displayAmount}
              onFocus={(e) => {
                setDisplayAmount(amount ? amount.toString() : '')
                setTimeout(() => e.target.select(), 0)
              }}
              onChange={(e) => {
                const raw = e.target.value.replace(/[^0-9]/g, '')
                setDisplayAmount(raw)
                const num = parseInt(raw, 10)
                setAmount(isNaN(num) ? '' : num)
              }}
              onBlur={() => {
                setDisplayAmount(formatInputCurrency(amount))
              }}
            />
            {isOverpay && (
              <label className="label">
                <span className="label-text-alt text-error font-medium">
                  Estás cobrando {formatCurrency(overpayAmount)} de más: quedará como saldo a favor del mes siguiente
                </span>
              </label>
            )}
            {isPartial && (
              <label className="label">
                <span className="label-text-alt text-warning">
                  Pago parcial - queda {formatCurrency(totalToPay - parsedAmount)}
                </span>
              </label>
            )}
          </div>
        </div>

        {/* Payment Method */}
        <div className="form-control">
          <label className="label">
            <span className="label-text text-sm font-medium">Metodo de pago</span>
          </label>
          <div className="flex gap-4">
            <label className="flex items-center gap-2 cursor-pointer">
              <input
                type="radio"
                className="radio radio-sm radio-primary"
                checked={paymentMethod === 'EFECTIVO'}
                onChange={() => setPaymentMethod('EFECTIVO')}
              />
              <span className="text-sm">Efectivo</span>
            </label>
            <label className="flex items-center gap-2 cursor-pointer">
              <input
                type="radio"
                className="radio radio-sm radio-primary"
                checked={paymentMethod === 'TRANSFERENCIA'}
                onChange={() => setPaymentMethod('TRANSFERENCIA')}
              />
              <span className="text-sm">Transferencia</span>
            </label>
          </div>
        </div>

        {/* Checkboxes */}
        <div className="flex gap-6 mt-4">
          {totalPunitory > 0 && (
            <label className="flex items-center gap-2 cursor-pointer">
              <input
                type="checkbox"
                className="checkbox checkbox-sm checkbox-success"
                checked={forgivePunitorios}
                onChange={(e) => setForgivePunitorios(e.target.checked)}
              />
              <span className="text-sm">Condonar punitorios</span>
            </label>
          )}

          <label className="flex items-center gap-2 cursor-pointer">
            <input
              type="checkbox"
              className="checkbox checkbox-sm checkbox-primary"
              checked={generateReceipt}
              onChange={(e) => setGenerateReceipt(e.target.checked)}
            />
            <span className="text-sm">Generar recibo</span>
          </label>
        </div>

        <div className="form-control mt-2">
          <label className="label">
            <span className="label-text text-sm">Observaciones</span>
          </label>
          <textarea
            className="textarea textarea-bordered textarea-sm"
            rows="2"
            value={observations}
            onChange={(e) => setObservations(e.target.value)}
            placeholder="Notas sobre el pago de deuda..."
          />
        </div>
        </>}
        </>}
      </div>

      {!paymentSuccess && (
        <div className="modal-action">
          <Button variant="ghost" size="sm" onClick={onClose}>
            {isBlocked ? 'Cerrar' : 'Cancelar'}
          </Button>
          {!isBlocked && (
          <Button
            variant="primary"
            size="sm"
            loading={isPaying}
            onClick={handleSubmit}
            disabled={!amount || amount <= 0 || !!previewError || isPreviewPending}
          >
            <CurrencyDollarIcon className="w-4 h-4" />
            Pagar Deuda
          </Button>
          )}
        </div>
      )}
    </Modal>
  )
}
