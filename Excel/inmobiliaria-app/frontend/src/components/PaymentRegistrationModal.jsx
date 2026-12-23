// Payment Registration Modal - Phase 5+
import { useState, useEffect } from 'react'
import { useNavigate } from 'react-router-dom'
import { usePaymentTransactions, usePunitoryPreview } from '../hooks/usePaymentTransactions'
import { useCanPayCurrentMonth, useDebts } from '../hooks/useDebts'
import { useMonthlyRecordDetail } from '../hooks/useMonthlyRecords'
import { useNotifications } from '../hooks/useNotifications'
import { useAuthStore } from '../stores/authStore'
import { formatServiceLabel, serviceSignedAmount } from '../utils/serviceLabel'
import api from '../services/api'
import toast from 'react-hot-toast'
import Modal from './ui/Modal'
import Button from './ui/Button'
import DateInput, { getLocalToday } from './ui/DateInput'
import PaymentDateNotice from './ui/PaymentDateNotice'
import BulkDebtPaymentModal from './BulkDebtPaymentModal'
import { selectBulkForRecord, bulkItemKey } from '../utils/bulkDebtAllocation'
import {
  CurrencyDollarIcon,
  ExclamationTriangleIcon,
  NoSymbolIcon,
  ClockIcon,
  EnvelopeIcon,
  PhoneIcon,
  CheckCircleIcon,
} from '@heroicons/react/24/outline'

const formatCurrency = (amount) => {
  if (!amount && amount !== 0) return '$0'
  return `$${Math.round(amount).toLocaleString('es-AR')}`
}

function formatDateLocal(dateVal) {
  if (!dateVal) return '-'
  const d = new Date(dateVal)
  const day = String(d.getUTCDate()).padStart(2, '0')
  const month = String(d.getUTCMonth() + 1).padStart(2, '0')
  const year = d.getUTCFullYear()
  return `${day}/${month}/${year}`
}

// Format number as $100.000 for display in input
const formatInputCurrency = (value) => {
  if (value === '' || value === null || value === undefined) return ''
  const num = typeof value === 'string' ? parseFloat(value) : value
  if (isNaN(num)) return ''
  return '$' + Math.round(num).toLocaleString('es-AR')
}

// Parse a formatted currency string back to a number
const parseInputCurrency = (str) => {
  if (!str) return ''
  // Remove $, dots (thousands sep) and spaces
  const cleaned = str.replace(/[$.\ ]/g, '').replace(/,/g, '.')
  if (cleaned === '' || cleaned === '-') return ''
  const num = parseFloat(cleaned)
  return isNaN(num) ? '' : num
}

export default function PaymentRegistrationModal({ record: recordProp, groupId, onClose }) {
  const navigate = useNavigate()
  const [paymentDate, setPaymentDate] = useState(getLocalToday())
  const [amount, setAmount] = useState('')
  const [displayAmount, setDisplayAmount] = useState('')
  const [paymentMethod, setPaymentMethod] = useState('EFECTIVO')
  const [forgivePunitorios, setForgivePunitorios] = useState(false)
  const [generateReceipt, setGenerateReceipt] = useState(true)
  const [observations, setObservations] = useState('')
  const [paymentSuccess, setPaymentSuccess] = useState(null) // { transactionId }
  const [showBulkModal, setShowBulkModal] = useState(false)

  // Notification hook for sending receipts
  const { sendCashReceipt } = useNotifications(groupId)
  const { payDebtsBulk, isPayingBulk } = useDebts(groupId)

  // Get fresh record data in real-time
  // Preserve isPenaltyRecord / isPostExpiry from the list record since the detail endpoint doesn't compute them
  const { data: freshRecord } = useMonthlyRecordDetail(groupId, recordProp?.id)
  const record = freshRecord
    ? { ...freshRecord, isPenaltyRecord: !!recordProp?.isPenaltyRecord, isPostExpiry: !!recordProp?.isPostExpiry }
    : recordProp

  const { registerPayment, isRegistering } = usePaymentTransactions(groupId)

  // Check if this specific period can be paid (chronological order)
  const { data: debtCheck, isLoading: isCheckingDebt } = useCanPayCurrentMonth(
    groupId,
    record?.contract?.id,
    { periodMonth: record?.periodMonth, periodYear: record?.periodYear }
  )
  const isBlocked = debtCheck && !debtCheck.canPay

  // "Pagar varias" (ver utils/bulkDebtAllocation.selectBulkForRecord): bloqueado → períodos
  // anteriores (Deudas y meses sin cerrar) + este mes como cola; este mes terminado sin Deuda
  // que debe → se cobra solo él, como Deuda (el registro común lo rechaza).
  const bulk = selectBulkForRecord({ debts: debtCheck?.debts, record, isBlocked })
  const selfPending = bulk.mode === 'SELF_PENDING'
  const canUseForm = !isBlocked && !selfPending

  // Get punitory preview when date changes
  const { data: punitoryPreview, error: punitoryPreviewError } = usePunitoryPreview(
    groupId,
    record?.id,
    paymentDate
  )

  const punitoryAmount = forgivePunitorios ? 0 : (punitoryPreview?.amount || 0)

  // Calculate total from raw record fields + the fresh punitory preview for the
  // selected payment date. NOTA: `record` acá puede venir de useMonthlyRecordDetail
  // (endpoint de detalle, sin el enrichment de la lista: no trae liveTotalDue/
  // livePunitoryAmount) — por eso se usan los campos crudos (rentAmount,
  // servicesTotal, ivaAmount, previousBalance), presentes en ambos endpoints, en
  // vez de los campos "live" que solo existen en la lista de Control Mensual.
  const isMultaRescision = !!record?.isPenaltyRecord
  const alquiler = record?.rentAmount || 0
  const servicios = record?.servicesTotal || 0
  const aFavorAnterior = record?.previousBalance || 0
  const iva = record?.ivaAmount || 0
  const alreadyPaid = record?.amountPaid || 0

  // `alreadyPaid` incluye la mora que ya se cobró este mes; esa plata no pagó alquiler ni
  // servicios, así que se suma al total para no proponer de menos (p. ej. al agregar un
  // servicio o el IVA a un mes ya pagado con mora).
  const punitoryPaidSoFar = punitoryPreview?.punitoryPaidSoFar || 0
  // Saldo a favor que entró después del vencimiento: hubo mora hasta ese día y una parte la pagó
  // el mismo saldo. Se muestra entera para que el desglose sume el restante.
  const punitoryPaidWithCredit = punitoryPreview?.punitoryPaidWithCredit || 0
  const lateCreditDate = punitoryPreview?.lateCreditDate || null
  const punitoryShown = punitoryAmount + punitoryPaidWithCredit
  const totalDue = Math.round(alquiler + servicios + punitoryAmount + punitoryPaidSoFar + iva - aFavorAnterior)
  const remaining = Math.max(totalDue - Math.round(alreadyPaid), 0)

  useEffect(() => {
    setAmount(remaining)
    setDisplayAmount(formatInputCurrency(remaining))
  }, [remaining])

  // Auto-generate receipt for cash payments
  useEffect(() => {
    setGenerateReceipt(paymentMethod === 'EFECTIVO')
  }, [paymentMethod])

  const handleSubmit = async () => {
    if (!amount || amount <= 0) return

    try {
      const result = await registerPayment({
        monthlyRecordId: record.id,
        paymentDate,
        amount: amount,
        paymentMethod,
        forgivePunitorios,
        generateReceipt,
        observations: observations || undefined,
      })

      // Auto-download receipt PDF for cash payments
      if (paymentMethod === 'EFECTIVO' && generateReceipt) {
        try {
          const txId = result?.transaction?.id || ''
          const tenantName = record?.contract?.tenant?.name || record?.tenant?.name || 'recibo'
          const response = await api.get(
            `/groups/${groupId}/reports/pago-efectivo/pdf?monthlyRecordId=${record.id}${txId ? `&transactionId=${txId}` : ''}`,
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

      // Show success state with send receipt options instead of closing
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

  const parsedAmount = typeof amount === 'number' ? amount : (parseFloat(amount) || 0)
  const isOverpay = parsedAmount > remaining
  const isPartial = parsedAmount > 0 && parsedAmount < remaining

  // "Pagar varias": reemplaza este modal por el de pago múltiple (deudas + este mes
  // actual como cola del waterfall), preservando debtCheck/record/groupId ya cargados.
  if (showBulkModal) {
    return (
      <BulkDebtPaymentModal
        debts={bulk.debts}
        groupId={groupId}
        currentRecord={bulk.mode === 'WITH_CURRENT' ? record : null}
        contextRecord={record}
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
    <Modal
      isOpen={true}
      onClose={onClose}
      title={paymentSuccess ? "Pago Registrado" : "Registrar Pago"}
      size="lg"
    >
      <div className="space-y-4">
        {/* Success State - Send Receipt */}
        {paymentSuccess && (
          <>
            <div className="text-center py-4">
              <CheckCircleIcon className="w-12 h-12 text-success mx-auto mb-2" />
              <h3 className="text-lg font-bold text-success">Pago registrado</h3>
              <p className="text-sm text-base-content/60 mt-1">
                {record?.tenant?.name} — {record?.property?.address}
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
                  disabled={!record?.tenant?.email}
                  title={!record?.tenant?.email ? 'Sin email registrado' : ''}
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
                  disabled={!record?.tenant?.phone}
                  title={!record?.tenant?.phone ? 'Sin teléfono registrado' : ''}
                >
                  <PhoneIcon className="w-4 h-4" />
                  WhatsApp
                </Button>
              </div>
              {(!record?.tenant?.email && !record?.tenant?.phone) && (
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
        {/* Contract Info Header */}
        <div className="bg-base-200 rounded-lg p-3">
          <div className="grid grid-cols-3 gap-2 text-sm">
            <div>
              <span className="text-base-content/60">Inquilino</span>
              <div className="font-semibold">{record?.tenant?.name}</div>
            </div>
            <div>
              <span className="text-base-content/60">Propiedad</span>
              <div className="font-semibold">{record?.property?.address}</div>
            </div>
            <div>
              <span className="text-base-content/60">Período</span>
              <div className="font-semibold">{record?.periodLabel}</div>
            </div>
          </div>
        </div>

        {/* Previous payments info for partial payments */}
        {alreadyPaid > 0 && (
          <div className="bg-info/10 border border-info/30 rounded-lg p-3">
            <div className="flex items-center gap-2 mb-2">
              <ClockIcon className="w-4 h-4 text-info" />
              <span className="font-semibold text-sm text-info">Pagos anteriores registrados</span>
            </div>
            <div className="space-y-1">
              {(record?.transactions || []).map((tx, i) => (
                <div key={tx.id || i} className="flex justify-between text-sm bg-base-100 rounded px-2 py-1">
                  <span>
                    Pago #{i + 1} — {formatDateLocal(tx.paymentDate)}
                    <span className="text-base-content/50 ml-1 text-xs">
                      ({tx.paymentMethod === 'TRANSFERENCIA' ? 'Transf.' : 'Efectivo'})
                    </span>
                  </span>
                  <span className="font-mono font-semibold text-success">{formatCurrency(tx.amount)}</span>
                </div>
              ))}
              <div className="flex justify-between text-sm font-bold pt-1 border-t border-info/20">
                <span>Total abonado</span>
                <span className="font-mono text-success">{formatCurrency(alreadyPaid)}</span>
              </div>
              {punitoryPreview?.lastPaymentDate && (
                <div className="text-xs text-base-content/60 mt-1">
                  Último pago: <strong>{formatDateLocal(punitoryPreview.lastPaymentDate)}</strong>
                </div>
              )}
            </div>
          </div>
        )}

        {/* DEBT BLOCK */}
        {isCheckingDebt && (
          <div className="flex justify-center py-4">
            <span className="loading loading-spinner loading-sm"></span>
            <span className="ml-2 text-sm">Verificando deudas...</span>
          </div>
        )}

        {isBlocked && (() => {
          const blocker = debtCheck.blockingPeriod || debtCheck.debts?.[0]
          return (
          <div className="bg-error/10 border-2 border-error/30 rounded-lg p-4">
            <div className="flex items-center gap-2 mb-3">
              <NoSymbolIcon className="w-6 h-6 text-error" />
              <span className="font-bold text-error text-lg">BLOQUEADO</span>
            </div>
            <p className="text-sm mb-3">
              Primero debe pagar <span className="font-semibold">{blocker?.periodLabel}</span> (el período impago más antiguo) antes de {record?.periodLabel}.
            </p>
            {debtCheck.debts?.length > 0 && (
              <div className="space-y-2 mb-4">
                {debtCheck.debts.map((d) => (
                  <div key={bulkItemKey(d)} className="flex justify-between bg-base-100 p-2 rounded text-sm">
                    <span className="font-medium">
                      {d.periodLabel}
                      {d.pendingClose && <span className="ml-1 text-[10px] text-warning font-normal">(sin cerrar)</span>}
                    </span>
                    <span className="font-mono text-error">{formatCurrency(d.total)}</span>
                  </div>
                ))}
              </div>
            )}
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
            {bulk.mode === 'WITH_CURRENT' && (
              <Button
                variant="outline"
                size="sm"
                className="w-full mt-2"
                onClick={() => setShowBulkModal(true)}
              >
                <CurrencyDollarIcon className="w-4 h-4" />
                Pagar varias
              </Button>
            )}
          </div>
          )
        })()}

        {selfPending && (
          <div className="bg-warning/10 border-2 border-warning/30 rounded-lg p-4 space-y-3">
            <div className="flex items-center gap-2">
              <ExclamationTriangleIcon className="w-6 h-6 text-warning" />
              <span className="font-bold">Mes terminado sin pasar a deuda</span>
            </div>
            <p className="text-sm">
              {record?.periodLabel || bulk.debts[0].periodLabel} quedó debiendo{' '}
              <span className="font-mono font-semibold">{formatCurrency(bulk.debts[0].total)}</span> y no se había
              pasado a deuda al cerrar. Se cobra como deuda, igual que un mes cerrado.
            </p>
            <Button variant="primary" size="sm" className="w-full" onClick={() => setShowBulkModal(true)}>
              <CurrencyDollarIcon className="w-4 h-4" />
              Cobrar como deuda
            </Button>
          </div>
        )}

        {/* Breakdown + Form (hidden if blocked) */}
        {canUseForm && <>
        <div className="bg-base-100 border border-base-300 rounded-lg p-4">
          <h3 className="font-semibold text-sm mb-3">Desglose</h3>

          <div className="space-y-1 text-sm">
            <div className="flex justify-between">
              <span>{isMultaRescision ? 'Multa Rescisión' : 'Alquiler'}</span>
              <span className="font-mono">{formatCurrency(record?.rentAmount)}</span>
            </div>

            <div className="divider my-1 text-xs">Servicios/Extras</div>

            {record?.services?.length > 0 ? (
              record.services.map((s) => (
                <div key={s.id} className="flex justify-between text-base-content/80">
                  <span className="ml-2">
                    {formatServiceLabel(s)}
                  </span>
                  <span className="font-mono">{formatCurrency(serviceSignedAmount(s))}</span>
                </div>
              ))
            ) : (
              <div className="text-base-content/50 ml-2 text-xs">Sin servicios</div>
            )}

            <div className="flex justify-between text-base-content/80">
              <span className="font-medium">Subtotal servicios</span>
              <span className="font-mono">{formatCurrency(record?.servicesTotal)}</span>
            </div>

            <div className="divider my-1"></div>

            {/* Punitorios */}
            <div className="flex justify-between">
              <span className={punitoryShown > 0 ? 'text-error' : ''}>
                {/* Label: "Punitorios Total" solo si hay tanto acumulados como nuevos */}
                {punitoryPreview?.accumulatedPunitory > 0 && punitoryPreview?.newPunitory > 0
                  ? 'Punitorios Total'
                  : 'Punitorios'}
                {punitoryPreview?.days > 0 && !forgivePunitorios && (
                  <span className="text-xs text-base-content/50 ml-1">
                    ({punitoryPreview.days} días)
                  </span>
                )}
                {forgivePunitorios && (
                  <span className="text-xs text-success ml-1">(Condonados)</span>
                )}
              </span>
              <span className={`font-mono ${punitoryShown > 0 ? 'text-error' : ''}`}>
                {formatCurrency(punitoryShown)}
              </span>
            </div>
            {/* Punitory detail */}
            {punitoryPreview && !forgivePunitorios && (
              <div className="text-[11px] text-base-content/50 ml-2 space-y-0.5">
                <div>Vencimiento: día {punitoryPreview.punitoryGraceDay} ({formatDateLocal(punitoryPreview.graceDate)})</div>
                {punitoryPreview.days > 0 && !lateCreditDate && (
                  <>
                    <div>Tasa diaria: {((punitoryPreview.punitoryPercent || 0) * 100).toFixed(2)}% sobre {formatCurrency(punitoryPreview.unpaidRentForPunitory != null ? punitoryPreview.unpaidRentForPunitory : (punitoryPreview.unpaidRent != null ? punitoryPreview.unpaidRent : punitoryPreview.baseRent))}</div>
                    {punitoryPreview.fromDate && punitoryPreview.toDate && (
                      <div>Calculados desde <span className="font-semibold">{formatDateLocal(punitoryPreview.fromDate)}</span> hasta <span className="font-semibold">{formatDateLocal(punitoryPreview.toDate)}</span></div>
                    )}
                  </>
                )}
                {/* Solo mostrar "sin punitorios" si realmente NO hay ningún punitorio (ni acumulados) */}
                {punitoryPreview.days === 0 && !(punitoryPreview.accumulatedPunitory > 0) && !(punitoryPaidWithCredit > 0) && (
                  <div className="text-success">Pago dentro del plazo — sin punitorios</div>
                )}
                {lateCreditDate && (
                  <div>
                    Mora sobre el alquiler completo hasta el <span className="font-semibold">{formatDateLocal(lateCreditDate)}</span>, cuando entró el saldo a favor
                  </div>
                )}
                {punitoryPaidWithCredit > 0 && (
                  <div>Pagados con el saldo a favor: <span className="font-semibold">{formatCurrency(punitoryPaidWithCredit)}</span></div>
                )}
                {punitoryPreview.accumulatedPunitory > 0 && (
                  <div className="mt-0.5 text-error/80 space-y-0.5">
                    <div>{lateCreditDate ? 'Punitorios impagos a esa fecha' : 'Punitorios acumulados'}: <span className="font-semibold">{formatCurrency(punitoryPreview.accumulatedPunitory)}</span></div>
                    {punitoryPreview.newPunitory > 0 && (
                      <div>{lateCreditDate ? 'Punitorios desde esa fecha' : `Punitorios nuevos (${punitoryPreview.days} día(s))`}: <span className="font-semibold">{formatCurrency(punitoryPreview.newPunitory)}</span></div>
                    )}
                  </div>
                )}
              </div>
            )}

            {/* IVA */}
            {iva > 0 && (
              <div className="flex justify-between">
                <span>IVA (21%)</span>
                <span className="font-mono">{formatCurrency(iva)}</span>
              </div>
            )}

            {/* A favor anterior */}
            {aFavorAnterior > 0 && (
              <div className="flex justify-between text-info">
                <span>A favor anterior</span>
                <span className="font-mono">-{formatCurrency(aFavorAnterior)}</span>
              </div>
            )}

            {/* Already paid */}
            {alreadyPaid > 0 && (
              <div className="flex justify-between text-success">
                <span>Ya abonado</span>
                <span className="font-mono">-{formatCurrency(alreadyPaid)}</span>
              </div>
            )}

            <div className="divider my-1"></div>

            <div className="flex justify-between text-lg font-bold">
              <span>RESTANTE A PAGAR</span>
              <span className="font-mono">{formatCurrency(remaining)}</span>
            </div>
          </div>
        </div>

        {/* Form Fields */}
        <div className="grid grid-cols-2 gap-4">
          {/* Payment Date */}
          <div className="form-control">
            <label className="label">
              <span className="label-text text-sm font-medium">
                Fecha de pago
              </span>
            </label>
            <DateInput
              value={paymentDate}
              onChange={setPaymentDate}
              className="input-sm"
            />
            <PaymentDateNotice paymentDate={paymentDate} error={punitoryPreviewError} />
          </div>

          {/* Amount */}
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
              className={`input input-bordered input-sm ${
                isPartial ? 'input-warning' : isOverpay ? 'input-info' : ''
              }`}
              value={displayAmount}
              onFocus={(e) => {
                // Show raw number on focus for easy editing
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
                // Format on blur
                setDisplayAmount(formatInputCurrency(amount))
              }}
            />
            {isPartial && (
              <label className="label">
                <span className="label-text-alt text-warning">
                  Pago parcial - faltan {formatCurrency(remaining - parsedAmount)}
                </span>
              </label>
            )}
            {isOverpay && (
              <label className="label">
                <span className="label-text-alt text-info">
                  Excedente a favor: {formatCurrency(parsedAmount - remaining)}
                </span>
              </label>
            )}
          </div>
        </div>

        {/* Payment Method */}
        <div className="form-control">
          <label className="label">
            <span className="label-text text-sm font-medium">Método de pago</span>
          </label>
          <div className="flex gap-4">
            <label className="flex items-center gap-2 cursor-pointer">
              <input
                type="radio"
                name="method"
                className="radio radio-sm radio-primary"
                checked={paymentMethod === 'EFECTIVO'}
                onChange={() => setPaymentMethod('EFECTIVO')}
              />
              <span className="text-sm">Efectivo</span>
            </label>
            <label className="flex items-center gap-2 cursor-pointer">
              <input
                type="radio"
                name="method"
                className="radio radio-sm radio-primary"
                checked={paymentMethod === 'TRANSFERENCIA'}
                onChange={() => setPaymentMethod('TRANSFERENCIA')}
              />
              <span className="text-sm">Transferencia</span>
            </label>
          </div>
        </div>

        {/* Checkboxes */}
        <div className="flex gap-6">
          <label className="flex items-center gap-2 cursor-pointer">
            <input
              type="checkbox"
              className="checkbox checkbox-sm checkbox-success"
              checked={forgivePunitorios}
              onChange={(e) => setForgivePunitorios(e.target.checked)}
            />
            <span className="text-sm">Condonar punitorios</span>
          </label>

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

        {/* Observations */}
        <div className="form-control">
          <label className="label">
            <span className="label-text text-sm">Observaciones</span>
          </label>
          <textarea
            className="textarea textarea-bordered textarea-sm"
            rows="2"
            value={observations}
            onChange={(e) => setObservations(e.target.value)}
            placeholder="Notas sobre el pago..."
          />
        </div>
        </>}
        </>}
      </div>

      {/* Actions (hidden on success — success has its own close button) */}
      {!paymentSuccess && (
        <div className="modal-action">
          <Button variant="ghost" size="sm" onClick={onClose}>
            Cancelar
          </Button>
          {canUseForm && (
            <Button
              variant="primary"
              size="sm"
              loading={isRegistering}
              onClick={handleSubmit}
              disabled={!amount || parseFloat(amount) <= 0 || !!punitoryPreviewError}
            >
              <CurrencyDollarIcon className="w-4 h-4" />
              Registrar Pago
            </Button>
          )}
        </div>
      )}
    </Modal>
  )
}
