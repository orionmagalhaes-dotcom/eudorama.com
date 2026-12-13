
import React, { useState, useEffect, useMemo, useRef } from 'react';
import { AppCredential, ClientDBRow, User } from '../types';
import { KocowaSignupAutomationCard } from './KocowaSignupAutomationCard';
import { IqiyiSignupAutomationCard } from './IqiyiSignupAutomationCard';
import {
    fetchCredentials,
    saveCredential,
    deleteCredential,
    getAssignedCredentialId,
    getCanonicalServiceKey,
    distributeUnassignedClients,
    autoAssignClientCredentials,
    CREDENTIAL_EXIT_HISTORY_KEY,
    getCredentialVersionKey,
    getLastCredentialRebalanceResult,
    safeDateMs
} from '../services/credentialService';
import {
    getAllClients,
    saveClientToDB,
    deleteClientPermanently,
    resetAllClientPasswords,
    hardDeleteAllClients,
    getHistoryLogs,
    clearHistoryLogs,
    verifyAdminLogin,
    updateAdminPassword,
    rotateAdminSessionVersion,
    ADMIN_SESSION_TOKEN_KEY,
    updateHistorySetting,
    getHistorySettings,
    enforceHistoryRetention,
    loadPersonalFinanceStore,
    savePersonalFinanceStore,
    submitVikiTvAutomationRequest,
    getVikiTvAutomationStatus,
    submitIqiyiTvAutomationRequest,
    getIqiyiTvAutomationStatus,
    type VikiTvAutomationStep,
    type VikiTvAutomationExecutionStatus,
    submitVikiPasswordAutomationRequest,
    getVikiPasswordAutomationStatus,
    type VikiPasswordAutomationStep,
    type VikiPasswordAutomationExecutionStatus,
    openVikiPaymentUpdateRequest,
    getVikiPaymentUpdateStatusRequest,
    verifyAndRenewVikiPaymentRequest,
    closeVikiPaymentUpdateRequest,
    type VikiPaymentUpdateResponse,
    syncVikiBillingHistoryRequest,
    syncAllVikiBillingHistoryRequest,
    type VikiBillingSyncResponse,
    openAssistedIqiyiVipCheckoutRequest,
    closeAssistedIqiyiVipCheckoutRequest,
    verifyIqiyiAccountVipRequest,
    supabase
} from '../services/clientService';
import {
    Plus, Trash2, Edit2, LogOut, Users, Search, AlertTriangle, X, ShieldAlert, Key,
    Clock, CheckCircle2, RefreshCw, Phone, Mail, Lock, Loader2, Eye, EyeOff,
    Calendar, Download, Upload, Shield, LayoutGrid, SortAsc, SortDesc, RotateCw,
    ShieldCheck, UsersRound, ArrowUpRight, ArrowDownRight, MessageCircle,
    Sun, Moon, Fingerprint, Copy, Check, Zap, BarChart3, TrendingUp, Wallet, PieChart, Undo2, TrendingDown, Settings2,
    Activity, Banknote, CreditCard, Eraser, ListFilter, ArrowUpDown, Wifi, Filter, ChevronRight, History, Tv2,
    UserX, Heart, ChevronLeft, ChevronDown, ChevronUp, Send, CalendarCheck, Sparkles, Layers, ExternalLink
} from 'lucide-react';

// --- PROPS INTERFACE ---
interface AdminPanelProps {
    onLogout: () => void;
}

const SERVICES: string[] = ['Viki Pass', 'Kocowa+', 'IQIYI', 'WeTV', 'DramaBox', 'Youku'];
const DEFAULT_PROMO_MESSAGE_TEMPLATE = 'Olá, {nome}! Tudo bem? Sentimos muito a sua falta aqui na EuDorama! 💜 Notamos que sua assinatura do {servicos} encerrou em {data_vencimento} ({tempo_sem_renovar}). Preparamos uma condição super especial para você voltar a maratonar seus doramas favoritos. Quer saber mais? Me dá um oi por aqui! 🍿✨';
const LEGACY_PROMO_MESSAGE_TEMPLATE = 'Ola {nome}! Sentimos sua falta na EuDorama. Notamos que sua assinatura do {servicos} venceu em {data_vencimento} ({tempo_sem_renovar}). Preparamos uma promocao especial para voce voltar a assistir seus doramas. Vamos conversar?';
const PLAN_OPTIONS: { label: string; value: string }[] = [
    { label: '1 Mês', value: '1' },
    { label: '3 Meses', value: '3' },
    { label: '6 Meses', value: '6' },
    { label: '12 Meses', value: '12' },
];

type VikiTvModel = 'samsung' | 'lg' | 'android';
const VIKI_TV_OPTIONS: { id: VikiTvModel; label: string; url: string }[] = [
    { id: 'samsung', label: 'Samsung TV', url: 'https://www.viki.com/samsungtv' },
    { id: 'lg', label: 'LG TV', url: 'https://www.viki.com/lgtv' },
    { id: 'android', label: 'Android TV', url: 'https://www.viki.com/androidtv' }
];

const normalizeVikiCodeInput = (value: string) => value.toLowerCase().replace(/[^a-z0-9]/g, '').slice(0, 6);
const isValidVikiTvCode = (value: string) => /^[a-z0-9]{6}$/.test(value);

type VikiTvUiExecutionStatus = 'idle' | VikiTvAutomationExecutionStatus;
const VIKI_TV_TERMINAL_STATUSES = new Set<VikiTvUiExecutionStatus>(['success', 'failed']);
type VikiPasswordUiExecutionStatus = 'idle' | VikiPasswordAutomationExecutionStatus;
const VIKI_PASSWORD_TERMINAL_STATUSES = new Set<VikiPasswordUiExecutionStatus>(['success', 'failed']);

const getVikiExecutionBadge = (status: VikiTvUiExecutionStatus) => {
    if (status === 'success') return { label: 'Conexao concluida', className: 'bg-emerald-100 text-emerald-700' };
    if (status === 'failed') return { label: 'Nao concluida', className: 'bg-red-100 text-red-700' };
    if (status === 'running') return { label: 'Conectando', className: 'bg-blue-100 text-blue-700' };
    if (status === 'queued') return { label: 'Preparando', className: 'bg-amber-100 text-amber-700' };
    return { label: 'Pronto', className: 'bg-gray-100 text-gray-600' };
};

const getVikiPasswordExecutionBadge = (status: VikiPasswordUiExecutionStatus) => {
    if (status === 'success') return { label: 'Senha atualizada', className: 'bg-emerald-100 text-emerald-700' };
    if (status === 'failed') return { label: 'Falhou', className: 'bg-red-100 text-red-700' };
    if (status === 'running') return { label: 'Executando', className: 'bg-blue-100 text-blue-700' };
    if (status === 'queued') return { label: 'Na fila', className: 'bg-amber-100 text-amber-700' };
    return { label: 'Aguardando', className: 'bg-gray-100 text-gray-600' };
};

const getVikiStepBadge = (status: 'pending' | 'running' | 'success' | 'failed') => {
    if (status === 'success') return { label: 'Feito', className: 'text-emerald-700 bg-emerald-100' };
    if (status === 'failed') return { label: 'Problema', className: 'text-red-700 bg-red-100' };
    if (status === 'running') return { label: 'Em andamento', className: 'text-blue-700 bg-blue-100' };
    return { label: 'Aguardando', className: 'text-gray-600 bg-gray-100' };
};

const getFriendlyStepLabel = (step: VikiTvAutomationStep | null) => {
    if (!step) return '';
    if (step.key === 'validation' || step.key === 'request' || step.key === 'dispatch') return 'Preparando a conexao';
    if (step.key === 'login') return 'Entrando na Viki';
    if (step.key === 'code') return 'Enviando o codigo da TV';
    if (step.key === 'logout') return 'Finalizando a conexao';
    return step.label;
};

const getFriendlyProgressMessage = (
    executionStatus: VikiTvUiExecutionStatus,
    currentStep: VikiTvAutomationStep | null
) => {
    if (executionStatus === 'idle') return 'Escolha sua TV, digite o codigo e clique em "Conectar TV".';
    if (executionStatus === 'queued') return 'Solicitacao recebida. Aguarde alguns segundos.';
    if (executionStatus === 'running') {
        if (!currentStep) return 'Estamos conectando a TV. Aguarde.';
        return `${getFriendlyStepLabel(currentStep)}...`;
    }
    return '';
};

const getFriendlyPasswordStepLabel = (step: VikiPasswordAutomationStep | null) => {
    if (!step) return '';
    if (step.key === 'request' || step.key === 'dispatch') return 'Preparando automacao';
    if (step.key === 'login') return 'Entrando na conta Viki';
    if (step.key === 'open_settings') return 'Abrindo configuracoes da conta';
    if (step.key === 'change_password') return 'Trocando a senha';
    if (step.key === 'verify_login') return 'Validando login com nova senha';
    if (step.key === 'logout') return 'Finalizando com logout';
    return step.label;
};

// CAPACITY_LIMITS moved to financeConfig.ts for single source of truth

import { getServicePrice } from '../services/pricingConfig';
import { 
    getAccountCost, 
    getAccountCycleDays, 
    getAccountMonthlyCost, 
    getCostSplit, 
    getRevenueSplit, 
    DEFAULT_AD_SPEND_PER_DAY, 
    DAYS_IN_MONTH, 
    formatCurrency, 
    getCapacityLimit,
    getAccountExpiryDate,
    getAccountDaysRemaining,
    getAccountStatus,
    computeRealAccountExpensesForPeriod,
    computeEstimatedFinanceMetrics,
    computeNonMonthlyFinanceStats
} from '../services/financeConfig';
import { ChargeWhatsappAutomationPanel } from './ChargeWhatsappAutomationPanel';
import { PersonalFinancePanel } from './PersonalFinancePanel';
import { syncSystemExpensesIntoPersonalStore } from '../services/personalFinanceConfig';

const toLocalInput = (isoString: string) => {
    if (!isoString) return '';
    try {
        const date = new Date(isoString);
        if (isNaN(date.getTime())) return '';
        const offset = date.getTimezoneOffset() * 60000;
        const localDate = new Date(date.getTime() - offset);
        return localDate.toISOString().slice(0, 16);
    } catch (e) { return ''; }
};
const toDateInput = (isoString: string) => {
    if (!isoString) return '';
    try {
        const date = new Date(isoString);
        if (isNaN(date.getTime())) return '';
        return date.toISOString().split('T')[0];
    } catch (e) { return ''; }
};

function normalizeSubscriptions(subs: any, defaultDuration: number = 1): string[] {
    let list: any[] = [];
    if (Array.isArray(subs)) {
        list = subs;
    } else if (typeof subs === 'string') {
        let cleaned = (subs as string).replace(/^\{|\}$/g, '');
        if (!cleaned) list = [];
        else if (cleaned.includes(';')) list = cleaned.split(';');
        else if (cleaned.includes(',')) list = cleaned.split(',');
        else if (cleaned.includes('+')) list = cleaned.split('+');
        else list = [cleaned];
    }

    const result: string[] = (list || [])
        .map((s: any): string => {
            let str = String(s).trim().replace(/^"|"$/g, '');
            if (!str) return '';
            const parts = str.split('|');
            const name = parts[0] || 'Desconhecido';
            const date = parts[1] || '1970-01-01T00:00:00.000Z'; // Use stable old date instead of new Date()
            const status = parts[2] || '0';
            const duration = (parts[3] && parts[3].trim() !== '') ? parts[3] : String(defaultDuration || 1);
            const tolerance = parts[4] || '';
            // 6th field: original payment date (for renewal calculations)
            // If not present, use the current date as original payment date
            const originalPaymentDate = parts[5] || date;
            return `${name}|${date}|${status}|${duration}|${tolerance}|${originalPaymentDate}`;
        });

    return result.filter((s: string): boolean => s.length > 0 && s.toLowerCase() !== 'null' && s !== '""' && !s.startsWith('|'));
}

const calculateExpiry = (dateStr: string, months: number) => {
    const d = new Date(dateStr);
    if (isNaN(d.getTime())) return new Date();
    const daysToAdd = (months || 1) * 30;
    d.setDate(d.getDate() + daysToAdd);
    return d;
};

const getDaysRemaining = (expiryDate: Date) => {
    const now = new Date();
    expiryDate.setHours(0, 0, 0, 0);
    now.setHours(0, 0, 0, 0);
    return Math.ceil((expiryDate.getTime() - now.getTime()) / (1000 * 60 * 60 * 24));
};

const getServiceBadgeClass = (service: string) => {
    const s = String(service || '').toLowerCase();
    if (s.includes('viki')) return 'bg-blue-100 text-blue-800 dark:bg-blue-900/40 dark:text-blue-300 border-blue-200 dark:border-blue-800';
    if (s.includes('kocowa')) return 'bg-purple-100 text-purple-800 dark:bg-purple-900/40 dark:text-purple-300 border-purple-200 dark:border-purple-800';
    if (s.includes('iqiyi')) return 'bg-emerald-100 text-emerald-800 dark:bg-emerald-900/40 dark:text-emerald-300 border-emerald-200 dark:border-emerald-800';
    if (s.includes('wetv')) return 'bg-orange-100 text-orange-800 dark:bg-orange-900/40 dark:text-orange-300 border-orange-200 dark:border-orange-800';
    if (s.includes('dramabox')) return 'bg-rose-100 text-rose-800 dark:bg-rose-900/40 dark:text-rose-300 border-rose-200 dark:border-rose-800';
    if (s.includes('youku')) return 'bg-indigo-100 text-indigo-800 dark:bg-indigo-900/40 dark:text-indigo-300 border-indigo-200 dark:border-indigo-800';
    return 'bg-gray-100 text-gray-800 dark:bg-gray-800 dark:text-gray-300 border-gray-200 dark:border-gray-700';
};

const getToleranceEndDate = (raw?: string | null) => {
    if (!raw) return null;
    const toleranceDate = new Date(raw);
    if (Number.isNaN(toleranceDate.getTime())) return null;
    toleranceDate.setHours(23, 59, 59, 999);
    return toleranceDate;
};

const isToleranceActive = (raw?: string | null, nowRef?: Date) => {
    const toleranceDate = getToleranceEndDate(raw);
    if (!toleranceDate) return false;
    const now = nowRef ? new Date(nowRef) : new Date();
    return toleranceDate.getTime() >= now.getTime();
};

const isSubscriptionActiveNow = (startDate: string, duration: number, toleranceRaw?: string | null, nowRef?: Date) => {
    const expiryDate = calculateExpiry(startDate, duration);
    const daysLeft = getDaysRemaining(new Date(expiryDate));
    if (daysLeft >= 0) return true;
    return isToleranceActive(toleranceRaw, nowRef);
};

const isExpiredBeyondGrace = (startDate: string, duration: number, toleranceRaw?: string | null, graceDays: number = 3, nowRef?: Date) => {
    if (isToleranceActive(toleranceRaw, nowRef)) return false;
    const now = nowRef ? new Date(nowRef) : new Date();
    now.setHours(0, 0, 0, 0);
    const cutoff = new Date(now);
    cutoff.setDate(cutoff.getDate() - graceDays);

    const expiryDate = calculateExpiry(startDate, duration);
    expiryDate.setHours(0, 0, 0, 0);
    return expiryDate.getTime() < cutoff.getTime();
};

const safeDateMs = (value?: string | null) => {
    if (!value) return 0;
    const ms = new Date(value).getTime();
    return Number.isNaN(ms) ? 0 : ms;
};

const normalizePhoneKey = (value?: string | null) => {
    const raw = String(value || '').trim();
    const digits = raw.replace(/\D/g, '');
    return digits || raw;
};

const normalizeServiceKey = (value?: string | null) => String(value || '').trim().toLowerCase();

type ChargeWhatsappEntry = {
    service: string;
    chargedAt?: string;
    subscriptionStartAt?: string;
};

const parseChargeWhatsappEntries = (raw: any): Record<string, ChargeWhatsappEntry> => {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return {};

    const normalized: Record<string, ChargeWhatsappEntry> = {};
    Object.entries(raw as Record<string, any>).forEach(([key, value]) => {
        if (!value || typeof value !== 'object') return;

        const serviceRaw = String((value as any).service || key || '').trim();
        const serviceKey = normalizeServiceKey(serviceRaw);
        if (!serviceKey) return;

        normalized[serviceKey] = {
            service: serviceRaw,
            chargedAt: String((value as any).chargedAt || '').trim(),
            subscriptionStartAt: String((value as any).subscriptionStartAt || '').trim()
        };
    });

    return normalized;
};

const getPendingChargeServices = (client: Partial<ClientDBRow>): string[] => {
    const gp = client.game_progress || {};
    const subscriptions = normalizeSubscriptions(client.subscriptions || [], client.duration_months || 1);
    const currentStartByService = new Map<string, string>();

    subscriptions.forEach((sub) => {
        const parts = sub.split('|');
        const serviceName = String(parts[0] || '').trim();
        const serviceKey = normalizeServiceKey(serviceName);
        if (!serviceKey || currentStartByService.has(serviceKey)) return;
        currentStartByService.set(serviceKey, String(parts[1] || '').trim());
    });

    const entryMap = parseChargeWhatsappEntries(gp?._charge_whatsapp_entries);
    const entryValues = Object.values(entryMap);
    if (entryValues.length > 0) {
        const pendingFromEntries = entryValues
            .filter((entry) => {
                const serviceKey = normalizeServiceKey(entry.service);
                if (!serviceKey) return false;
                const currentStart = currentStartByService.get(serviceKey);
                if (!currentStart) return false;
                const trackedStart = String(entry.subscriptionStartAt || '').trim();
                if (!trackedStart) return true;
                return trackedStart === currentStart;
            })
            .map((entry) => String(entry.service || '').trim())
            .filter(Boolean);
        return Array.from(new Set(pendingFromEntries));
    }

    const services = Array.isArray(gp?._charge_whatsapp_services) ? gp._charge_whatsapp_services : [];
    const normalizedServices = services.map((service: any) => String(service || '').trim()).filter(Boolean);
    if (normalizedServices.length > 0) {
        return Array.from(new Set(normalizedServices));
    }

    const legacyLastService = String(gp?._charge_whatsapp_last_service || '').trim();
    if (legacyLastService && client.is_contacted) {
        return [legacyLastService];
    }

    return [];
};

const buildChargeTrackingPatchAfterRenewal = (
    client: Partial<ClientDBRow>,
    renewedServices: string[]
): Partial<ClientDBRow> => {
    const clearKeys = new Set((renewedServices || []).map((service) => normalizeServiceKey(service)).filter(Boolean));
    if (clearKeys.size === 0) return {};

    const currentProgress = client.game_progress || {};
    const previousServices = Array.isArray(currentProgress._charge_whatsapp_services) ? currentProgress._charge_whatsapp_services : [];
    const nextServices = previousServices
        .map((service: any) => String(service || '').trim())
        .filter((service: string) => service.length > 0 && !clearKeys.has(normalizeServiceKey(service)));

    const nextEntryMap = parseChargeWhatsappEntries(currentProgress._charge_whatsapp_entries);
    Object.keys(nextEntryMap).forEach((key) => {
        if (clearKeys.has(key)) delete nextEntryMap[key];
    });

    const trackedServices = Object.values(nextEntryMap).map((entry) => String(entry.service || '').trim()).filter(Boolean);
    const mergedServices = Array.from(new Set([...nextServices, ...trackedServices]));

    const nextProgress: Record<string, any> = {
        ...currentProgress,
        _charge_whatsapp_services: mergedServices,
        _charge_whatsapp_entries: nextEntryMap
    };

    if (mergedServices.length === 0) {
        delete nextProgress._charge_whatsapp_last_service;
        delete nextProgress._charge_whatsapp_last_at;
    } else if (nextProgress._charge_whatsapp_last_service && clearKeys.has(normalizeServiceKey(nextProgress._charge_whatsapp_last_service))) {
        nextProgress._charge_whatsapp_last_service = mergedServices[mergedServices.length - 1];
    }

    return {
        game_progress: nextProgress,
        is_contacted: mergedServices.length > 0
    };
};

const getServicesWithUpdatedStartDate = (beforeSubs: string[], afterSubs: string[]): string[] => {
    const beforeStartByService = new Map<string, string>();
    beforeSubs.forEach((sub) => {
        const parts = sub.split('|');
        const serviceName = String(parts[0] || '').trim();
        const serviceKey = normalizeServiceKey(serviceName);
        if (!serviceKey || beforeStartByService.has(serviceKey)) return;
        beforeStartByService.set(serviceKey, String(parts[1] || '').trim());
    });

    const changed = new Set<string>();
    afterSubs.forEach((sub) => {
        const parts = sub.split('|');
        const serviceName = String(parts[0] || '').trim();
        const serviceKey = normalizeServiceKey(serviceName);
        if (!serviceKey) return;

        const previousStart = beforeStartByService.get(serviceKey);
        const currentStart = String(parts[1] || '').trim();
        if (previousStart && currentStart && previousStart !== currentStart) {
            changed.add(serviceName);
        }
    });

    return Array.from(changed);
};

const getExpiringSortMeta = (client: ClientDBRow) => {
    const subs = normalizeSubscriptions(client.subscriptions || [], client.duration_months);
    const expiring = subs
        .map((s) => {
            const parts = s.split('|');
            const startMs = safeDateMs(parts[1]);
            const duration = parseInt(parts[3] || '1');
            const expiry = calculateExpiry(parts[1], duration);
            const days = getDaysRemaining(expiry);
            return { startMs, expiryMs: expiry.getTime(), days };
        })
        .filter((item) => item.days <= 5 && item.days >= 0);

    if (expiring.length === 0) {
        return {
            nearestExpiryMs: Number.MAX_SAFE_INTEGER,
            inclusionMs: safeDateMs(client.created_at) || safeDateMs(client.purchase_date)
        };
    }

    const nearestExpiryMs = Math.min(...expiring.map((item) => item.expiryMs));
    const latestSubStartMs = Math.max(...expiring.map((item) => item.startMs));
    const inclusionMs = Math.max(latestSubStartMs, safeDateMs(client.created_at), safeDateMs(client.purchase_date));
    return { nearestExpiryMs, inclusionMs };
};

const getChargeTagMeta = (client: Partial<ClientDBRow>) => {
    const gp = client.game_progress || {};
    const lastAt = gp?._charge_whatsapp_last_at || null;
    const lastAtMs = safeDateMs(lastAt);
    const pendingServices = getPendingChargeServices(client);
    const hasSent = pendingServices.length > 0;
    const baseLabel = hasSent && lastAtMs ? `Cobranca enviada em ${new Date(lastAtMs).toLocaleDateString()}` : 'Cobranca enviada';
    return {
        hasSent,
        label: hasSent && pendingServices.length > 1 ? `${baseLabel} (${pendingServices.length})` : baseLabel
    };
};

const getCredentialHealth = (service: string, publishedAt: string, currentUsers: number) => {
    const pubDate = new Date(publishedAt);
    const now = new Date();
    const diffTime = now.getTime() - pubDate.getTime();
    const daysActive = Math.floor(diffTime / (1000 * 60 * 60 * 24));
    const serviceLower = service.toLowerCase();
    const limit = getCapacityLimit(service);
    const expiryLimit = getAccountCycleDays(service);
    const daysRemaining = expiryLimit - daysActive;
    const expiryDate = new Date(pubDate);
    expiryDate.setDate(expiryDate.getDate() + expiryLimit);

    if (daysRemaining < 0) {
        return { 
            label: 'Vencida', 
            color: 'text-red-600 bg-red-50 border-red-200 dark:bg-red-900/30 dark:text-red-300 dark:border-red-800', 
            icon: <AlertTriangle size={14} />,
            daysRemaining,
            expiryDate,
            daysActive,
            cycleDays: expiryLimit
        };
    }

    if (daysRemaining <= 5) {
        return { 
            label: daysRemaining === 0 ? 'Vence Hoje' : `Vence em ${daysRemaining}d`, 
            color: 'text-amber-700 bg-amber-50 border-amber-200 dark:bg-amber-900/30 dark:text-amber-300 dark:border-amber-800', 
            icon: <Clock size={14} />,
            daysRemaining,
            expiryDate,
            daysActive,
            cycleDays: expiryLimit
        };
    }

    if (serviceLower.includes('viki')) {
        if (currentUsers >= 8) return { label: 'Superlotada', color: 'text-orange-600 bg-orange-50 border-orange-200 dark:bg-orange-900/30 dark:text-orange-300', icon: <UsersRound size={14} />, daysRemaining, expiryDate, daysActive, cycleDays: expiryLimit };
        if (currentUsers >= 7) return { label: 'Cheia', color: 'text-amber-700 bg-amber-50 border-amber-200 dark:bg-amber-900/30 dark:text-amber-300', icon: <UsersRound size={14} />, daysRemaining, expiryDate, daysActive, cycleDays: expiryLimit };
    }

    if (currentUsers >= limit && limit < 9000) return { label: 'Superlotada', color: 'text-orange-600 bg-orange-50 border-orange-200 dark:bg-orange-900/30 dark:text-orange-300', icon: <UsersRound size={14} />, daysRemaining, expiryDate, daysActive, cycleDays: expiryLimit };
    return { label: 'Saudável', color: 'text-green-600 bg-green-50 border-green-200 dark:bg-green-900/30 dark:text-green-300', icon: <CheckCircle2 size={14} />, daysRemaining, expiryDate, daysActive, cycleDays: expiryLimit };
};

const CREDENTIAL_ASSIGNMENT_SNAPSHOT_KEY = 'credential_assignment_snapshot_v2';

type CredentialClientEntry = {
    clientId: string;
    name: string;
    phoneNumber: string;
    startDate: string;
    expiryDate: Date;
    daysLeft: number;
    isActive: boolean;
    reason: string;
    serviceName: string;
};

type CredentialExitEntry = {
    eventKey: string;
    clientId: string;
    name: string;
    phoneNumber: string;
    serviceLower: string;
    serviceName: string;
    reason: string;
    leftAt: string;
    expiredAt?: string;
};

type CredentialAssignmentCurrentEntry = {
    clientId: string;
    clientName: string;
    phoneNumber: string;
    serviceLower: string;
    serviceName: string;
    credentialId: string;
    credentialVersion: string;
    credentialPublishedAt: string;
    expiryDateIso?: string;
};

type CredentialAssignmentSnapshotEntry = CredentialAssignmentCurrentEntry & {
    assignedAt: string;
};

type CredentialCardDetails = {
    versionKey: string;
    entries: CredentialClientEntry[];
    exitedEntries: CredentialExitEntry[];
    hasExpired: boolean;
    expiredClient?: { name: string; phoneNumber: string; expiryDate: Date; daysLeft: number };
};

type AdminVikiPasswordCredentialJob = {
    credentialId: string;
    credentialEmail: string;
    serviceName: string;
    requestId: string | null;
    executionStatus: VikiPasswordUiExecutionStatus;
    message: string | null;
    steps: VikiPasswordAutomationStep[];
    startedAt: string;
    finishedAt?: string;
    dbUpdated: boolean;
};

const waitMs = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

const matchesCredentialService = (credentialService: string, serviceLower: string) => {
    const dbService = (credentialService || '').toLowerCase().trim();
    const subService = (serviceLower || '').toLowerCase().trim();
    if (!dbService || !subService) return false;
    return dbService.includes(subService) || subService.includes(dbService);
};

const parseHistoryMap = <T,>(rawValue: string | undefined, fallback: T): T => {
    if (!rawValue) return fallback;
    try {
        const parsed = JSON.parse(rawValue);
        if (!parsed || typeof parsed !== 'object') return fallback;
        return parsed as T;
    } catch {
        return fallback;
    }
};

const buildAssignmentSignature = (map: Record<string, { credentialVersion: string }>) => {
    const keys = Object.keys(map).sort();
    return keys.map(k => `${k}|${map[k].credentialVersion}`).join('||');
};

export const AdminPanel: React.FC<AdminPanelProps> = ({ onLogout }) => {
    useEffect(() => {
        console.log("DIAGNOSTICO: PAINEL ADMIN CARREGADO EM " + new Date().toISOString());
    }, []);
    const [activeTab, setActiveTab] = useState<'clients' | 'credentials' | 'buscar_login' | 'danger' | 'finances' | 'trash' | 'history' | 'charge_whatsapp'>('clients');
    const [financeSubTab, setFinanceSubTab] = useState<'system' | 'personal'>('system');
    const [clientFilterStatus, setClientFilterStatus] = useState<'all' | 'expiring' | 'debtor' | 'tolerance'>('all');
    const [clientSortByExpiry, setClientSortByExpiry] = useState(false);
    const [darkMode, setDarkMode] = useState(false);
    const [credentials, setCredentials] = useState<AppCredential[]>([]);
    const [clients, setClients] = useState<ClientDBRow[]>([]);
    const [loading, setLoading] = useState(false);
    const [savingClient, setSavingClient] = useState(false);
    const [clientSearch, setClientSearch] = useState('');
    const [loginSearchQuery, setLoginSearchQuery] = useState('');
    const [copiedId, setCopiedId] = useState<string | null>(null);
    const [promoMessageTemplate, setPromoMessageTemplate] = useState(() => {
        const stored = localStorage.getItem('admin_promo_message_template');
        if (!stored || stored === LEGACY_PROMO_MESSAGE_TEMPLATE) {
            return DEFAULT_PROMO_MESSAGE_TEMPLATE;
        }
        return stored;
    });
    const fileInputRef = useRef<HTMLInputElement>(null);

    // States para a consulta otimizada de vencimentos
    const [dateStart, setDateStart] = useState(() => {
        const now = new Date();
        const start = new Date(now.getFullYear(), now.getMonth(), 1);
        return `${start.getFullYear()}-${String(start.getMonth() + 1).padStart(2, '0')}-${String(start.getDate()).padStart(2, '0')}`;
    });
    const [dateEnd, setDateEnd] = useState(() => {
        const now = new Date();
        const end = new Date(now.getFullYear(), now.getMonth() + 1, 0);
        return `${end.getFullYear()}-${String(end.getMonth() + 1).padStart(2, '0')}-${String(end.getDate()).padStart(2, '0')}`;
    });
    const [groupedVencimentos, setGroupedVencimentos] = useState<any[]>([]);
    const [flatVencimentos, setFlatVencimentos] = useState<any[]>([]);
    const [periodAccounts, setPeriodAccounts] = useState<any[]>([]);
    const [vencimentosViewMode, setVencimentosViewMode] = useState<'flat' | 'grouped' | 'apps'>('flat');
    const [vencimentosSearchTerm, setVencimentosSearchTerm] = useState('');
    const [vencimentosServiceFilter, setVencimentosServiceFilter] = useState('ALL');
    const [vencimentosStatusFilter, setVencimentosStatusFilter] = useState('ALL');
    const [isVencimentosListExpanded, setIsVencimentosListExpanded] = useState(false);
    const [periodCosts, setPeriodCosts] = useState<{
        accounts: number;
        orionAccounts: number;
        adSpend: number;
        orionAdSpend: number;
        days: number;
    }>({ accounts: 0, orionAccounts: 0, adSpend: 0, orionAdSpend: 0, days: 0 });
    const [totalPeriod, setTotalPeriod] = useState(0);
    const [orionPeriod, setOrionPeriod] = useState(0);
    const [periodEstimated, setPeriodEstimated] = useState<{ gross: number; net: number; count: number }>({
        gross: 0,
        net: 0,
        count: 0
    });
    const [hasConsulted, setHasConsulted] = useState(false);
    const [showIndividualAccounts, setShowIndividualAccounts] = useState(false);
    const [showAdminPassModal, setShowAdminPassModal] = useState(false);
    const [adminPassForm, setAdminPassForm] = useState({ currentPass: '', newPass: '', confirmPass: '' });
    const [adminPassState, setAdminPassState] = useState<{ loading: boolean; error?: string; success?: string }>({ loading: false });

    const openAdminPassModal = () => {
        setAdminPassForm({ currentPass: '', newPass: '', confirmPass: '' });
        setAdminPassState({ loading: false });
        setShowAdminPassModal(true);
    };

    const handleChangeAdminAccessPassword = async (e: React.FormEvent) => {
        e.preventDefault();
        if (!adminPassForm.currentPass.trim()) {
            setAdminPassState({ loading: false, error: 'Informe a senha atual.' });
            return;
        }
        if (adminPassForm.newPass.trim().length < 4) {
            setAdminPassState({ loading: false, error: 'A nova senha deve ter pelo menos 4 caracteres.' });
            return;
        }
        if (adminPassForm.newPass !== adminPassForm.confirmPass) {
            setAdminPassState({ loading: false, error: 'A confirmação da nova senha não confere.' });
            return;
        }

        setAdminPassState({ loading: true });
        try {
            const validCurrent = await verifyAdminLogin('admin', adminPassForm.currentPass);
            if (!validCurrent) {
                setAdminPassState({ loading: false, error: 'Senha atual incorreta.' });
                return;
            }
            const ok = await updateAdminPassword(adminPassForm.newPass.trim());
            if (!ok) {
                setAdminPassState({ loading: false, error: 'Falha ao atualizar a senha no banco de dados.' });
                return;
            }
            setAdminPassForm({ currentPass: '', newPass: '', confirmPass: '' });
            setAdminPassState({ loading: false, success: 'Senha alterada e sessões antigas desconectadas! Faça login com a nova senha.' });
            setTimeout(() => {
                setShowAdminPassModal(false);
                onLogout();
            }, 1200);
        } catch (err: any) {
            setAdminPassState({ loading: false, error: err?.message || 'Erro ao alterar a senha.' });
        }
    };

    const [projectionMonths, setProjectionMonths] = useState<number>(1);
    const [statsReferenceDate, setStatsReferenceDate] = useState<number>(() => {
        const saved = localStorage.getItem('admin_stats_reference');
        if (saved) return parseInt(saved);
        const d = new Date();
        return new Date(d.getFullYear(), d.getMonth(), 1).getTime();
    });
    const [isConfirmingReset, setIsConfirmingReset] = useState(false);

    const [credForm, setCredForm] = useState<Partial<AppCredential>>({ service: SERVICES[0], email: '', password: '', isVisible: true, publishedAt: new Date().toISOString() });
    const [credSortOrder, setCredSortOrder] = useState<'asc' | 'desc'>('desc');
    const [expandedCreds, setExpandedCreds] = useState<Record<string, boolean>>({});
    const [clientModalOpen, setClientModalOpen] = useState(false);
    const [credModalOpen, setCredModalOpen] = useState(false);

    const [newSubService, setNewSubService] = useState(SERVICES[0]);
    const [newSubPlan, setNewSubPlan] = useState('1');
    const [daysToAddInputs, setDaysToAddInputs] = useState<Record<number, number>>({});
    const [showAdminVikiTvModal, setShowAdminVikiTvModal] = useState(false);
    const [adminVikiTvTarget, setAdminVikiTvTarget] = useState<{
        clientId: string;
        clientName: string;
        phoneNumber: string;
        serviceName: string;
        credentialEmail: string;
        credentialPassword: string;
    } | null>(null);
    const [selectedAdminVikiTvModel, setSelectedAdminVikiTvModel] = useState<VikiTvModel | null>(null);
    const [adminVikiTvCode, setAdminVikiTvCode] = useState('');
    const [adminVikiTvError, setAdminVikiTvError] = useState<string | null>(null);
    const [adminVikiTvBackendMessage, setAdminVikiTvBackendMessage] = useState<string | null>(null);
    const [isSubmittingAdminVikiTv, setIsSubmittingAdminVikiTv] = useState(false);
    const [adminVikiTvRequestId, setAdminVikiTvRequestId] = useState<string | null>(null);
    const [adminVikiTvExecutionStatus, setAdminVikiTvExecutionStatus] = useState<VikiTvUiExecutionStatus>('idle');
    const [adminVikiTvSteps, setAdminVikiTvSteps] = useState<VikiTvAutomationStep[]>([]);
    const [adminVikiPasswordSelection, setAdminVikiPasswordSelection] = useState<Record<string, boolean>>({});
    const [adminVikiPasswordNewPassword, setAdminVikiPasswordNewPassword] = useState('');
    const [adminVikiPasswordIsAuto, setAdminVikiPasswordIsAuto] = useState(false);
    const [adminVikiPasswordError, setAdminVikiPasswordError] = useState<string | null>(null);
    const [adminVikiPasswordSummary, setAdminVikiPasswordSummary] = useState<string | null>(null);
    const [adminVikiPasswordJobs, setAdminVikiPasswordJobs] = useState<AdminVikiPasswordCredentialJob[]>([]);
    const [isAdminVikiPasswordProcessing, setIsAdminVikiPasswordProcessing] = useState(false);
    const [isVikiAutomationExpanded, setIsVikiAutomationExpanded] = useState(false);
    const [vikiSubCheckById, setVikiSubCheckById] = useState<Record<string, {
        loading: boolean;
        active?: boolean;
        planText?: string;
        checkedAt?: string;
        error?: string;
    }>>({});
    const [vikiPayUpdateById, setVikiPayUpdateById] = useState<Record<string, {
        loading: boolean;
        sessionId?: string;
        status?: VikiPaymentUpdateResponse['status'];
        portalUrl?: string;
        renewed?: boolean;
        renewedAt?: string;
        planText?: string;
        hasPaymentErrorBanner?: boolean;
        message?: string;
        error?: string;
    }>>({});
    const vikiPayPollRef = useRef<Record<string, number>>({});
    const [vikiBillingSyncById, setVikiBillingSyncById] = useState<Record<string, {
        loading: boolean;
        success?: boolean;
        lastPaymentDateBr?: string;
        expiryDateBr?: string;
        updateOnDateBr?: string;
        hasPaymentErrorBanner?: boolean;
        message?: string;
        error?: string;
    }>>({});
    const [vikiBatchSyncState, setVikiBatchSyncState] = useState<{
        loading: boolean;
        message?: string;
        error?: string;
    }>({ loading: false });
    const [iqiyiPayById, setIqiyiPayById] = useState<Record<string, {
        loading: boolean;
        sessionId?: string;
        url?: string;
        vipText?: string;
        activated?: boolean;
        message?: string;
        error?: string;
    }>>({});

    const [clientForm, setClientForm] = useState<Partial<ClientDBRow>>({
        phone_number: '', client_name: '', subscriptions: [], duration_months: 1, is_debtor: false, purchase_date: toLocalInput(new Date().toISOString()), client_password: '', observation: ''
    });

    // History State
    const [historyLogs, setHistoryLogs] = useState<any[]>([]);
    const [retentionDays, setRetentionDays] = useState('7');
    const [historyLoading, setHistoryLoading] = useState(false);
    const [credentialAssignmentSnapshot, setCredentialAssignmentSnapshot] = useState<Record<string, CredentialAssignmentSnapshotEntry>>({});
    const [credentialExitHistory, setCredentialExitHistory] = useState<Record<string, CredentialExitEntry[]>>({});
    const [credentialTrackingReady, setCredentialTrackingReady] = useState(false);
    const reconcileSignatureRef = useRef('');

    // Ad Spend State (persisted in localStorage)
    const [adSpendEnabled, setAdSpendEnabled] = useState<boolean>(() => {
        const saved = localStorage.getItem('admin_ad_spend_enabled');
        return saved ? saved === 'true' : true;
    });
    const [adSpendPerDay, setAdSpendPerDay] = useState<number>(() => {
        const saved = localStorage.getItem('admin_ad_spend_per_day');
        return saved ? parseFloat(saved) : DEFAULT_AD_SPEND_PER_DAY;
    });

    // Persist ad spend settings
    useEffect(() => {
        localStorage.setItem('admin_ad_spend_enabled', String(adSpendEnabled));
    }, [adSpendEnabled]);
    useEffect(() => {
        localStorage.setItem('admin_ad_spend_per_day', String(adSpendPerDay));
    }, [adSpendPerDay]);

    // Mantém credenciais e gastos com anúncios sincronizados automaticamente na Finança Pessoal
    useEffect(() => {
        if (credentials.length === 0) return;
        let cancelled = false;
        const timer = setTimeout(async () => {
            try {
                const store = await loadPersonalFinanceStore();
                const synced = syncSystemExpensesIntoPersonalStore(store, {
                    credentials,
                    adSpend: { enabled: adSpendEnabled, perDay: adSpendPerDay }
                });
                if (!cancelled && synced.changed) {
                    await savePersonalFinanceStore(synced.store);
                }
            } catch { }
        }, 400);
        return () => {
            cancelled = true;
            clearTimeout(timer);
        };
    }, [credentials, adSpendEnabled, adSpendPerDay]);
    useEffect(() => {
        localStorage.setItem('admin_promo_message_template', promoMessageTemplate);
    }, [promoMessageTemplate]);

    useEffect(() => { loadData(); }, []);

    const loadData = async () => {
        setLoading(true);
        try {
            const [creds, allClients, logs, settings] = await Promise.all([fetchCredentials(), getAllClients(), getHistoryLogs(), getHistorySettings()]);

            // --- AUTO CLEANUP LOGIC ---
            // 1. Remove subscriptions expired > 3 days ago (except those in tolerance)
            // 2. Trash clients with no remaining subscriptions

            const now = new Date();

            const updates: Promise<any>[] = [];

            allClients.forEach(client => {
                const subs = normalizeSubscriptions(client.subscriptions, client.duration_months);

                // LOGIC 1: RESTORE TRASHED CLIENTS WITH ACTIVE SUBS (apenas se NÃO foi exclusão manual)
                if (client.deleted) {
                    if (client.game_progress?._manual_deleted) {
                        return; // Cliente movido manualmente para a lixeira não deve ser auto-restaurado
                    }
                    const hasActiveSub = subs.some(s => {
                        const parts = s.split('|');
                        const startDate = parts[1] || client.purchase_date;
                        const duration = parseInt(parts[3] || '1');
                        const toleranceRaw = parts[4] || '';
                        return isSubscriptionActiveNow(startDate, duration, toleranceRaw, now);
                    });

                    if (hasActiveSub) {
                        console.log(`[SAFETY RESTORE] Restaurando ${client.client_name} da lixeira (Assinatura Ativa).`);
                        updates.push(saveClientToDB({ ...client, deleted: false }));
                    }
                    return; // Next client
                }

                // LOGIC 2: CLEANUP ACTIVE CLIENTS
                if (subs.length === 0) return; // Already empty

                let changed = false;
                let lastExpiryMs = 0;
                const lastServices = subs.map(s => s.split('|')[0].trim()).filter(Boolean);

                const activeSubs = subs.filter(s => {
                    const parts = s.split('|');
                    const startDate = parts[1] || client.purchase_date;
                    const duration = parseInt(parts[3] || '1');
                    const toleranceRaw = parts[4] || '';
                    const expiry = calculateExpiry(startDate, duration);
                    if (expiry.getTime() > lastExpiryMs) {
                        lastExpiryMs = expiry.getTime();
                    }

                    if (isExpiredBeyondGrace(startDate, duration, toleranceRaw, 3, now)) {
                        changed = true;
                        return false; // Remove
                    }
                    return true; // Keep
                });

                if (changed) {
                    if (activeSubs.length === 0) {
                        // Move to trash if no subs left
                        console.log(`[CLEANUP] Movendo ${client.client_name} para lixeira (Sem assinaturas).`);
                        const nextProgress = {
                            ...(client.game_progress || {}),
                            _deleted_at: client.game_progress?._deleted_at || new Date().toISOString(),
                            _expired_at: lastExpiryMs > 0 ? new Date(lastExpiryMs).toISOString() : new Date().toISOString(),
                            _last_services: lastServices
                        };
                        updates.push(saveClientToDB({ ...client, subscriptions: [], deleted: true, game_progress: nextProgress }));
                    } else {
                        // Just update subs
                        console.log(`[CLEANUP] Removendo assinaturas antigas de ${client.client_name}.`);
                        updates.push(saveClientToDB({ ...client, subscriptions: activeSubs }));
                    }
                }
            });

            if (updates.length > 0) {
                await Promise.all(updates);
                // Reload to reflect changes
                const refreshed = await getAllClients();
                setClients(refreshed);
            } else {
                setClients(allClients);
            }

            setCredentials(creds.filter(c => c.service !== 'SYSTEM_CONFIG'));
            setHistoryLogs(logs);
            setCredentialAssignmentSnapshot(parseHistoryMap<Record<string, CredentialAssignmentSnapshotEntry>>(settings[CREDENTIAL_ASSIGNMENT_SNAPSHOT_KEY], {}));
            setCredentialExitHistory(parseHistoryMap<Record<string, CredentialExitEntry[]>>(settings[CREDENTIAL_EXIT_HISTORY_KEY], {}));
            setCredentialTrackingReady(true);
        } catch (e) { console.error(e); }
        setLoading(false);
    };

    const parseBoundaryDate = (dateStr: string, isEnd = false): Date => {
        if (!dateStr) return new Date();
        const clean = dateStr.trim();
        if (clean.includes('T')) {
            const d = new Date(clean);
            if (isEnd) d.setHours(23, 59, 59, 999);
            else d.setHours(0, 0, 0, 0);
            return d;
        }
        const parts = clean.split('-');
        if (parts.length === 3) {
            const year = parseInt(parts[0], 10);
            const month = parseInt(parts[1], 10) - 1;
            const day = parseInt(parts[2], 10);
            if (isEnd) {
                return new Date(year, month, day, 23, 59, 59, 999);
            }
            return new Date(year, month, day, 0, 0, 0, 0);
        }
        const d = new Date(clean);
        if (isEnd) d.setHours(23, 59, 59, 999);
        else d.setHours(0, 0, 0, 0);
        return d;
    };

    const handleConsultVencimentos = (customStart?: string, customEnd?: string) => {
        const sDate = customStart ?? dateStart;
        const eDate = customEnd ?? dateEnd;
        if (!sDate || !eDate) return;
        const start = parseBoundaryDate(sDate, false);
        const end = parseBoundaryDate(eDate, true);

        // 1. Assinaturas de clientes vencendo no período (Receitas)
        const activeClients = clients.filter(c => !c.deleted);
        const clientMap: Record<string, any> = {};
        const allExpiringAccounts: any[] = [];
        let globalSum = 0;
        let orionPeriodRevenue = 0;

        activeClients.forEach(client => {
            const subs = normalizeSubscriptions(client.subscriptions, client.duration_months);
            subs.forEach((sub, subIdx) => {
                const parts = sub.split('|');
                const sName = parts[0];
                const startDate = parts[1];
                const duration = parseInt(parts[3] || '1');
                const expiry = calculateExpiry(startDate, duration);

                // Normalização para comparação exata no calendário sem divergência de fuso horário
                const expForComparison = new Date(expiry.getFullYear(), expiry.getMonth(), expiry.getDate(), 12, 0, 0);

                if (expForComparison >= start && expForComparison <= end) {
                    const price = getServicePrice(sName, duration);
                    const split = getRevenueSplit(sName);
                    const orionShare = price * split.orion;
                    const daysLeft = getDaysRemaining(new Date(expiry));

                    // Credencial vinculada
                    let assignedEmail: string | undefined;
                    const credId = getAssignedCredentialId(client.manual_credentials, sName);
                    if (credId) {
                        const foundCred = credentials.find(c => c.id === credId);
                        if (foundCred) assignedEmail = foundCred.email;
                    }

                    // Objeto individual de conta de cliente que vence
                    allExpiringAccounts.push({
                        id: `${client.id || client.phone_number}_${sName}_${startDate}_${subIdx}`,
                        clientId: client.id,
                        clientName: client.client_name || 'Sem Nome',
                        phoneNumber: client.phone_number,
                        service: sName,
                        startDate,
                        duration,
                        expiry,
                        daysRemaining: daysLeft,
                        price,
                        orionRevenue: orionShare,
                        isMonthly: duration === 1,
                        assignedCredentialEmail: assignedEmail,
                        clientRef: client
                    });

                    // Agrupamento por cliente
                    if (!clientMap[client.phone_number]) {
                        clientMap[client.phone_number] = {
                            id: client.id,
                            name: client.client_name || 'Sem Nome',
                            phone: client.phone_number,
                            vencimentos: [],
                            totalUser: 0,
                            clientRef: client
                        };
                    }

                    clientMap[client.phone_number].vencimentos.push({
                        service: sName,
                        expiry: expiry,
                        price: price,
                        isMonthly: duration === 1,
                        daysRemaining: daysLeft,
                        startDate,
                        assignedCredentialEmail: assignedEmail
                    });

                    clientMap[client.phone_number].totalUser += price;
                    globalSum += price;
                    orionPeriodRevenue += orionShare;
                }
            });
        });

        // 2. Contas dos apps (credenciais) que realmente necessitaram de atualização/renovação no período
        const realExpenses = computeRealAccountExpensesForPeriod(credentials, start, end);
        const expiringAccounts = realExpenses.occurrences;
        const totalAccCost = realExpenses.totalCost;
        const orionAccCost = realExpenses.orionCost;

        // 3. Gastos com anúncios proporcionais aos dias do período (100% Orion)
        const diffMs = end.getTime() - start.getTime();
        const periodDays = Math.max(1, Math.round(diffMs / (1000 * 60 * 60 * 24)));
        const periodAdSpend = adSpendEnabled ? (adSpendPerDay * periodDays) : 0;
        const orionAdSpendPeriod = periodAdSpend;

        // Ordenações
        allExpiringAccounts.sort((a, b) => a.expiry.getTime() - b.expiry.getTime());
        const finalGrouped = Object.values(clientMap).sort((a, b) => a.name.localeCompare(b.name));
        expiringAccounts.sort((a, b) => a.expiryDate.getTime() - b.expiryDate.getTime());

        const periodEstimatedMetrics = computeEstimatedFinanceMetrics({
            clients: activeClients,
            historyLogs,
            totalMonthlyAccountCosts: 0,
            monthlyAdSpend: 0,
            periodStart: start,
            periodEnd: end,
            periodAccountCosts: totalAccCost,
            periodAdSpend
        });

        setFlatVencimentos(allExpiringAccounts);
        setGroupedVencimentos(finalGrouped);
        setPeriodAccounts(expiringAccounts);
        setTotalPeriod(globalSum);
        setOrionPeriod(orionPeriodRevenue);
        setPeriodEstimated({
            gross: periodEstimatedMetrics.estimatedPeriodGross,
            net: periodEstimatedMetrics.estimatedPeriodNet,
            count: periodEstimatedMetrics.estimatedPeriodCount
        });
        setPeriodCosts({
            accounts: totalAccCost,
            orionAccounts: orionAccCost,
            adSpend: periodAdSpend,
            orionAdSpend: orionAdSpendPeriod,
            days: periodDays
        });
        setHasConsulted(true);
    };

    const applyQuickPeriod = (type: 'today' | 'next7' | 'next15' | 'next30' | 'thisMonth' | 'nextMonth') => {
        const now = new Date();
        let s = new Date(now);
        let e = new Date(now);

        if (type === 'today') {
            // hoje
        } else if (type === 'next7') {
            e.setDate(e.getDate() + 7);
        } else if (type === 'next15') {
            e.setDate(e.getDate() + 15);
        } else if (type === 'next30') {
            e.setDate(e.getDate() + 30);
        } else if (type === 'thisMonth') {
            s = new Date(now.getFullYear(), now.getMonth(), 1);
            e = new Date(now.getFullYear(), now.getMonth() + 1, 0);
        } else if (type === 'nextMonth') {
            s = new Date(now.getFullYear(), now.getMonth() + 1, 1);
            e = new Date(now.getFullYear(), now.getMonth() + 2, 0);
        }

        const formatIso = (d: Date) => {
            const year = d.getFullYear();
            const month = String(d.getMonth() + 1).padStart(2, '0');
            const day = String(d.getDate()).padStart(2, '0');
            return `${year}-${month}-${day}`;
        };

        const sStr = formatIso(s);
        const eStr = formatIso(e);
        setDateStart(sStr);
        setDateEnd(eStr);
        handleConsultVencimentos(sStr, eStr);
    };

    // Auto-consulta inicial quando os clientes e credenciais carregam
    useEffect(() => {
        if (clients.length > 0 && dateStart && dateEnd) {
            handleConsultVencimentos(dateStart, dateEnd);
        }
    }, [clients.length, credentials.length, historyLogs.length, adSpendPerDay, adSpendEnabled]);

    const filteredFlatVencimentos = useMemo(() => {
        return (flatVencimentos || []).filter(item => {
            if (!item) return false;
            if (vencimentosServiceFilter !== 'ALL') {
                if (!String(item.service || '').toLowerCase().includes(vencimentosServiceFilter.toLowerCase())) {
                    return false;
                }
            }
            if (vencimentosStatusFilter === 'today') {
                if (item.daysRemaining !== 0) return false;
            } else if (vencimentosStatusFilter === 'next7') {
                if (item.daysRemaining < 0 || item.daysRemaining > 7) return false;
            } else if (vencimentosStatusFilter === 'expired') {
                if (item.daysRemaining >= 0) return false;
            }
            if (vencimentosSearchTerm && vencimentosSearchTerm.trim()) {
                const term = vencimentosSearchTerm.toLowerCase().trim();
                const matchName = String(item.clientName || '').toLowerCase().includes(term);
                const matchPhone = String(item.phoneNumber || '').toLowerCase().includes(term);
                const matchService = String(item.service || '').toLowerCase().includes(term);
                const matchCred = String(item.assignedCredentialEmail || '').toLowerCase().includes(term);
                return matchName || matchPhone || matchService || matchCred;
            }
            return true;
        });
    }, [flatVencimentos, vencimentosServiceFilter, vencimentosStatusFilter, vencimentosSearchTerm]);

    const copyToClipboard = (text: string, id: string) => {
        navigator.clipboard.writeText(text.trim());
        setCopiedId(id);
        setTimeout(() => setCopiedId(null), 2000);
    };

    const handleCheckVikiSubscription = async (cred: AppCredential) => {
        setVikiSubCheckById(prev => ({
            ...prev,
            [cred.id]: { loading: true }
        }));
        try {
            const base = (localStorage.getItem('whatsapp_motor_base_url') || '').trim().replace(/\/+$/, '');
            const url = base ? `${base}/api/whatsapp/viki-check-subscription` : '/api/whatsapp/viki-check-subscription';
            const res = await fetch(url, {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ email: cred.email, password: cred.password })
            });
            const data: any = await res.json().catch(() => ({}));
            if (res.ok && data.success) {
                setVikiSubCheckById(prev => ({
                    ...prev,
                    [cred.id]: {
                        loading: false,
                        active: Boolean(data.active),
                        planText: data.planText,
                        checkedAt: data.checkedAt
                    }
                }));
            } else {
                const detail =
                    res.status === 404
                        ? 'Rota não encontrada no motor (faça git pull && pm2 restart viki-motor na AWS).'
                        : data?.error || data?.message || `Erro HTTP ${res.status} no servidor.`;
                setVikiSubCheckById(prev => ({
                    ...prev,
                    [cred.id]: {
                        loading: false,
                        active: false,
                        error: detail
                    }
                }));
            }
        } catch (err: any) {
            setVikiSubCheckById(prev => ({
                ...prev,
                [cred.id]: {
                    loading: false,
                    active: false,
                    error: 'Servidor do motor offline ou inacessível.'
                }
            }));
        }
    };

    const stopVikiPayPoll = (credId: string) => {
        const timerId = vikiPayPollRef.current[credId];
        if (timerId) {
            window.clearInterval(timerId);
            delete vikiPayPollRef.current[credId];
        }
    };

    useEffect(() => {
        return () => {
            Object.keys(vikiPayPollRef.current).forEach(stopVikiPayPoll);
        };
    }, []);

    const applyVikiRenewalState = async (credId: string, res: VikiPaymentUpdateResponse) => {
        const renewedAt = res.renewedAt || new Date().toISOString();
        setCredentials(prev => prev.map(c => (c.id === credId ? { ...c, publishedAt: renewedAt } : c)));
        setVikiPayUpdateById(prev => ({
            ...prev,
            [credId]: {
                loading: false,
                sessionId: res.sessionId,
                status: 'updated_and_renewed',
                portalUrl: res.portalUrl,
                renewed: true,
                renewedAt,
                planText: res.planText,
                hasPaymentErrorBanner: false,
                message: res.message || 'Pagamento atualizado e conta renovada no painel!',
            }
        }));
        await loadData();
    };

    const handleOpenVikiPaymentUpdate = async (cred: AppCredential) => {
        stopVikiPayPoll(cred.id);
        setVikiPayUpdateById(prev => ({
            ...prev,
            [cred.id]: { loading: true, message: 'Abrindo página de pagamento na Viki...' }
        }));
        try {
            const res = await openVikiPaymentUpdateRequest({
                credentialId: cred.id,
                email: cred.email,
                password: cred.password
            });
            if (!res.success || !res.sessionId) {
                setVikiPayUpdateById(prev => ({
                    ...prev,
                    [cred.id]: {
                        loading: false,
                        status: 'error',
                        error: res.message || 'Não foi possível abrir a página de pagamento.'
                    }
                }));
                return;
            }

            setVikiPayUpdateById(prev => ({
                ...prev,
                [cred.id]: {
                    loading: false,
                    sessionId: res.sessionId,
                    status: res.status,
                    portalUrl: res.portalUrl,
                    hasPaymentErrorBanner: res.hasPaymentErrorBanner,
                    planText: res.planText,
                    message: res.message,
                }
            }));

            const sessionId = res.sessionId;
            vikiPayPollRef.current[cred.id] = window.setInterval(async () => {
                const st = await getVikiPaymentUpdateStatusRequest(sessionId);
                if (st.status === 'updated_and_renewed' && st.renewed) {
                    stopVikiPayPoll(cred.id);
                    await applyVikiRenewalState(cred.id, st);
                } else if (st.status === 'closed') {
                    stopVikiPayPoll(cred.id);
                }
            }, 3500);
        } catch (err: any) {
            setVikiPayUpdateById(prev => ({
                ...prev,
                [cred.id]: {
                    loading: false,
                    status: 'error',
                    error: err?.message || 'Erro ao contatar o motor.'
                }
            }));
        }
    };

    const handleVerifyAndRenewVikiPayment = async (cred: AppCredential) => {
        const current = vikiPayUpdateById[cred.id];
        if (!current?.sessionId) return;
        setVikiPayUpdateById(prev => ({
            ...prev,
            [cred.id]: { ...prev[cred.id], loading: true, error: undefined }
        }));
        try {
            const res = await verifyAndRenewVikiPaymentRequest(current.sessionId);
            if (res.success && res.renewed) {
                stopVikiPayPoll(cred.id);
                await applyVikiRenewalState(cred.id, res);
            } else {
                setVikiPayUpdateById(prev => ({
                    ...prev,
                    [cred.id]: {
                        ...prev[cred.id],
                        loading: false,
                        status: res.status || 'awaiting_user_update',
                        hasPaymentErrorBanner: res.hasPaymentErrorBanner,
                        message: res.message,
                        error: res.success ? undefined : res.message
                    }
                }));
            }
        } catch (err: any) {
            setVikiPayUpdateById(prev => ({
                ...prev,
                [cred.id]: { ...prev[cred.id], loading: false, error: err?.message || 'Erro ao verificar.' }
            }));
        }
    };

    const handleCloseVikiPaymentUpdate = async (cred: AppCredential) => {
        const current = vikiPayUpdateById[cred.id];
        stopVikiPayPoll(cred.id);
        if (current?.sessionId) {
            await closeVikiPaymentUpdateRequest(current.sessionId);
        }
        setVikiPayUpdateById(prev => {
            const copy = { ...prev };
            delete copy[cred.id];
            return copy;
        });
    };

    const applyVikiBillingSyncResult = (credId: string, res: VikiBillingSyncResponse) => {
        if (res.success && res.lastPaymentDateIso) {
            setCredentials(prev => prev.map(c => (c.id === credId ? { ...c, publishedAt: res.lastPaymentDateIso! } : c)));
        }
        setVikiBillingSyncById(prev => ({
            ...prev,
            [credId]: {
                loading: false,
                success: res.success,
                lastPaymentDateBr: res.lastPaymentDateBr,
                expiryDateBr: res.expiryDateBr,
                updateOnDateBr: res.updateOnDateBr,
                hasPaymentErrorBanner: res.hasPaymentErrorBanner,
                message: res.message,
                error: res.success ? undefined : res.message
            }
        }));
    };

    const handleSyncVikiBillingHistory = async (cred: AppCredential) => {
        setVikiBillingSyncById(prev => ({
            ...prev,
            [cred.id]: { loading: true, message: 'Lendo #billing-history na Viki...' }
        }));
        try {
            const res = await syncVikiBillingHistoryRequest({
                credentialId: cred.id,
                email: cred.email,
                password: cred.password
            });
            applyVikiBillingSyncResult(cred.id, res);
            if (res.success && res.updatedInDb) {
                await loadData();
            }
        } catch (err: any) {
            setVikiBillingSyncById(prev => ({
                ...prev,
                [cred.id]: { loading: false, error: err?.message || 'Erro ao sincronizar histórico Viki.' }
            }));
        }
    };

    const handleSyncAllVikiBillingHistory = async (vikiCreds: AppCredential[]) => {
        if (vikiCreds.length === 0) return;
        const ids = vikiCreds.map(c => c.id);
        setVikiBatchSyncState({ loading: true, message: `Sincronizando histórico de ${vikiCreds.length} contas Viki...` });
        ids.forEach(id => {
            setVikiBillingSyncById(prev => ({ ...prev, [id]: { loading: true, message: 'Na fila de sincronização...' } }));
        });
        try {
            const res = await syncAllVikiBillingHistoryRequest(ids);
            (res.results || []).forEach(item => {
                const targetId = item.credentialId || vikiCreds.find(c => c.email.toLowerCase() === item.email.toLowerCase())?.id;
                if (targetId) applyVikiBillingSyncResult(targetId, item);
            });
            setVikiBatchSyncState({
                loading: false,
                message: `Sincronização concluída: ${res.syncedCount}/${res.total} conta(s) atualizada(s) pelo último pagamento.${res.failedCount > 0 ? ` (${res.failedCount} sem histórico/erro)` : ''}`,
                error: res.success ? undefined : res.message
            });
            if (res.syncedCount > 0) {
                await loadData();
            }
        } catch (err: any) {
            setVikiBatchSyncState({
                loading: false,
                error: err?.message || 'Erro ao sincronizar contas Viki.'
            });
            ids.forEach(id => {
                setVikiBillingSyncById(prev => ({ ...prev, [id]: { loading: false, error: 'Falha no lote.' } }));
            });
        }
    };

    const handleOpenIqiyiVipCheckout = async (cred: AppCredential) => {
        setIqiyiPayById(prev => ({
            ...prev,
            [cred.id]: { loading: true, message: 'Abrindo Aderir a VIP no navegador...' }
        }));
        try {
            const res = await openAssistedIqiyiVipCheckoutRequest({ email: cred.email, password: cred.password });
            setIqiyiPayById(prev => ({
                ...prev,
                [cred.id]: {
                    loading: false,
                    sessionId: res.sessionId,
                    url: res.url,
                    message: res.message,
                    error: res.success ? undefined : res.message
                }
            }));
        } catch (err: any) {
            setIqiyiPayById(prev => ({
                ...prev,
                [cred.id]: { loading: false, error: err?.message || 'Erro ao abrir checkout iQIYI.' }
            }));
        }
    };

    const handleVerifyAndRenewIqiyiVip = async (cred: AppCredential) => {
        setIqiyiPayById(prev => ({
            ...prev,
            [cred.id]: { ...prev[cred.id], loading: true, error: undefined }
        }));
        try {
            const res = await verifyIqiyiAccountVipRequest({ email: cred.email, password: cred.password });
            if (res.success && res.activated) {
                const renewedAt = new Date().toISOString();
                await saveCredential({ ...cred, publishedAt: renewedAt });
                setCredentials(prev => prev.map(item => (item.id === cred.id ? { ...item, publishedAt: renewedAt } : item)));
                await loadData();
            }
            setIqiyiPayById(prev => ({
                ...prev,
                [cred.id]: {
                    ...prev[cred.id],
                    loading: false,
                    activated: res.activated,
                    vipText: res.vipText,
                    message: res.activated ? 'VIP ativo! Conta renovada automaticamente no painel.' : res.message,
                    error: res.success ? undefined : res.message
                }
            }));
        } catch (err: any) {
            setIqiyiPayById(prev => ({
                ...prev,
                [cred.id]: { ...prev[cred.id], loading: false, error: err?.message || 'Erro ao verificar VIP.' }
            }));
        }
    };

    const handleCloseIqiyiVipCheckout = async (cred: AppCredential) => {
        const cur = iqiyiPayById[cred.id];
        if (cur?.sessionId) {
            await closeAssistedIqiyiVipCheckoutRequest(cur.sessionId);
        }
        setIqiyiPayById(prev => {
            const copy = { ...prev };
            delete copy[cred.id];
            return copy;
        });
    };

    const financeStats = useMemo(() => {
        const activeClients = clients.filter(c => !c.deleted);

        let grossRevenue = 0;
        let pendingRevenue = 0;
        const serviceBreakdown: Record<string, { count: number, monthlyCount: number, revenue: number, pending: number }> = {};

        SERVICES.forEach(s => serviceBreakdown[s] = { count: 0, monthlyCount: 0, revenue: 0, pending: 0 });

        // Admin revenue tracking (100% Orion)
        let orionRevenue = 0;

        // Count active monthly subscriptions for revenue
        activeClients.forEach(client => {
            const subs = normalizeSubscriptions(client.subscriptions, client.duration_months);
            subs.forEach(sub => {
                const parts = sub.split('|');
                const duration = parseInt(parts[3] || '1');

                // Only count monthly subscriptions (duration = 1 month)
                if (duration !== 1) return;

                const sName = parts[0];
                const startDate = parts[1];
                const price = getServicePrice(sName, duration);

                const expiry = calculateExpiry(startDate, duration);
                const daysLeft = getDaysRemaining(expiry);

                if (serviceBreakdown[sName]) {
                    // Only count non-expired subscriptions for revenue
                    if (daysLeft >= 0) {
                        grossRevenue += price;
                        serviceBreakdown[sName].revenue += price;

                        // 100% Orion
                        const split = getRevenueSplit(sName);
                        orionRevenue += price * split.orion;
                    } else {
                        pendingRevenue += price;
                        serviceBreakdown[sName].pending += price;
                    }
                    serviceBreakdown[sName].count++;
                    serviceBreakdown[sName].monthlyCount++;
                }
            });
        });

        // --- ACCOUNT COSTS ---
        // Count credentials by service to calculate costs
        const accountCosts: Record<string, { count: number, cycleCost: number, cycleDays: number, monthlyCostPerAccount: number, totalCost: number }> = {};
        let totalAccountCosts = 0;
        let orionCosts = 0;

        credentials.forEach(cred => {
            if (!cred.isVisible) return;
            const serviceName = cred.service;
            const cycleCost = getAccountCost(serviceName);
            const cycleDays = getAccountCycleDays(serviceName);
            const monthlyCost = getAccountMonthlyCost(serviceName);

            if (monthlyCost > 0) {
                if (!accountCosts[serviceName]) {
                    accountCosts[serviceName] = { count: 0, cycleCost, cycleDays, monthlyCostPerAccount: monthlyCost, totalCost: 0 };
                }
                accountCosts[serviceName].count++;
                accountCosts[serviceName].totalCost += monthlyCost;
                totalAccountCosts += monthlyCost;

                const split = getCostSplit(serviceName);
                orionCosts += monthlyCost * split.orion;
            }
        });

        // --- AD SPEND (100% Orion) ---
        const monthlyAdSpend = adSpendEnabled ? adSpendPerDay * DAYS_IN_MONTH : 0;
        const orionAdSpend = monthlyAdSpend;

        // --- NET PROFIT ---
        const orionProfit = orionRevenue - orionCosts - orionAdSpend;
        const totalProfit = grossRevenue - totalAccountCosts - monthlyAdSpend;

        // Count new and lost subscriptions from HISTORY LOGS since reset date
        // Only count monthly subscriptions (look for "30 dias" in log details)
        let newSubscriptionsSinceReset = 0;
        let churnedSubscriptionsSinceReset = 0;

        historyLogs.forEach(log => {
            const logTime = new Date(log.created_at).getTime();
            // Only count logs after the reset date
            if (logTime <= statsReferenceDate) return;

            const details = log.details || '';
            // Only count if it's a 30-day (monthly) subscription
            const isMonthly = details.includes('30 dias');
            if (!isMonthly) return;

            if (log.action === 'Assinatura Adicionada') {
                newSubscriptionsSinceReset++;
            } else if (log.action === 'Assinatura Removida' || log.action === 'Cliente Removido') {
                churnedSubscriptionsSinceReset++;
            }
        });

        const totalSubscriptionsCounted = Object.values(serviceBreakdown).reduce((acc, curr) => acc + curr.monthlyCount, 0);

        const churnRate = totalSubscriptionsCounted > 0 ? (churnedSubscriptionsSinceReset / (totalSubscriptionsCounted + churnedSubscriptionsSinceReset)) * 100 : 0;
        const avgTicket = totalSubscriptionsCounted > 0 ? grossRevenue / totalSubscriptionsCounted : 0;
        const projection = grossRevenue + (newSubscriptionsSinceReset * avgTicket * projectionMonths);

        const estimated = computeEstimatedFinanceMetrics({
            clients: activeClients,
            historyLogs,
            totalMonthlyAccountCosts: totalAccountCosts,
            monthlyAdSpend
        });

        const nonMonthly = computeNonMonthlyFinanceStats(activeClients, credentials, SERVICES);

        return {
            grossRevenue,
            pendingRevenue,
            totalClients: totalSubscriptionsCounted,
            newClientsThisMonth: newSubscriptionsSinceReset,
            churnCount: churnedSubscriptionsSinceReset,
            churnRate,
            serviceBreakdown,
            projection,
            averageTicket: avgTicket,
            // Costs & Orion 100%
            accountCosts,
            totalAccountCosts,
            monthlyAdSpend,
            totalProfit,
            estimated,
            nonMonthly,
            orion: {
                revenue: orionRevenue,
                costs: orionCosts,
                adSpend: orionAdSpend,
                profit: orionProfit
            }
        };
    }, [clients, projectionMonths, statsReferenceDate, historyLogs, credentials, adSpendEnabled, adSpendPerDay]);


    const groupedCredentials = useMemo<Record<string, AppCredential[]>>(() => {
        const groups: Record<string, AppCredential[]> = {};
        const sorted = [...credentials].sort((a, b) => {
            const timeA = new Date(a.publishedAt).getTime();
            const timeB = new Date(b.publishedAt).getTime();
            return credSortOrder === 'asc' ? timeA - timeB : timeB - timeA;
        });
        sorted.forEach(c => {
            if (!groups[c.service]) groups[c.service] = [];
            groups[c.service].push(c);
        });
        return groups;
    }, [credentials, credSortOrder]);

    const adminVikiPasswordCandidates = useMemo(() => (
        [...credentials]
            .filter((credential) => {
                const service = String(credential.service || '').toLowerCase();
                if (!service.includes('viki')) return false;
                if (!credential.isVisible) return false;
                if (!String(credential.email || '').trim()) return false;
                if (!String(credential.password || '').trim()) return false;
                if (String(credential.email || '').toLowerCase().includes('demo')) return false;
                return true;
            })
            .sort((a, b) => new Date(b.publishedAt).getTime() - new Date(a.publishedAt).getTime())
    ), [credentials]);

    const adminVikiPasswordSelectedCount = useMemo(
        () => adminVikiPasswordCandidates.filter((credential) => !!adminVikiPasswordSelection[credential.id]).length,
        [adminVikiPasswordCandidates, adminVikiPasswordSelection]
    );

    useEffect(() => {
        setAdminVikiPasswordSelection((prev) => {
            const allowed = new Set(adminVikiPasswordCandidates.map((credential) => credential.id));
            const next: Record<string, boolean> = {};
            Object.entries(prev).forEach(([id, checked]) => {
                if (allowed.has(id) && checked) next[id] = true;
            });
            return next;
        });
    }, [adminVikiPasswordCandidates]);

    const formatDate = (dateStr?: string) => {
        if (!dateStr) return 'Sem data';
        const d = new Date(dateStr);
        if (isNaN(d.getTime())) return 'Sem data';
        return d.toLocaleDateString();
    };

    const credentialAssignmentData = useMemo(() => {
        const details: Record<string, CredentialCardDetails> = {};
        const assignments: Record<string, CredentialAssignmentCurrentEntry> = {};
        if (credentials.length === 0 || clients.length === 0) return { details, assignments };

        const sortedCredentials = [...credentials]
            .sort((a, b) => new Date(a.publishedAt).getTime() - new Date(b.publishedAt).getTime());

        sortedCredentials.forEach(credential => {
            const versionKey = getCredentialVersionKey(credential);
            const persistedExits = Array.isArray(credentialExitHistory[versionKey]) ? credentialExitHistory[versionKey] : [];
            details[credential.id] = {
                versionKey,
                entries: [],
                exitedEntries: [...persistedExits].sort((a, b) => new Date(b.leftAt).getTime() - new Date(a.leftAt).getTime()),
                hasExpired: false
            };
        });

        const visibleServiceCreds = sortedCredentials.filter(c => c.isVisible && !(c.email || '').toLowerCase().includes('demo'));
        if (visibleServiceCreds.length === 0) return { details, assignments };

        const getSubscriptionDetail = (subscriptions: string[], client: ClientDBRow, serviceLower: string) => {
            let fallback: { serviceName: string; startDate: string; duration: number; toleranceUntil: string; isActive: boolean } | null = null;
            for (const sub of subscriptions) {
                const parts = sub.split('|');
                const name = (parts[0] || '').trim();
                if (!name) continue;
                const nameLower = name.toLowerCase();
                if (!nameLower.includes(serviceLower)) continue;
                const startDate = parts[1] || client.purchase_date;
                const duration = parseInt(parts[3] || String(client.duration_months || 1));
                const toleranceUntil = parts[4] || '';
                const isActive = isSubscriptionActiveNow(startDate, duration, toleranceUntil);
                const current = { serviceName: name, startDate, duration, toleranceUntil, isActive };
                if (isActive) return current;
                if (!fallback) fallback = current;
            }
            return fallback;
        };

        const sortedClients = [...clients].sort((a, b) => (a.id || '').localeCompare(b.id || ''));
        const activeRankMapByService = new Map<string, Map<string, number>>();
        const allRankMapByService = new Map<string, Map<string, number>>();
        const getRankMapForService = (serviceLower: string, includeInactive: boolean) => {
            const targetMap = includeInactive ? allRankMapByService : activeRankMapByService;
            const cached = targetMap.get(serviceLower);
            if (cached) return cached;
            const clientsForService = sortedClients
                .filter(c => {
                    if (c.deleted) return false;
                    const subscriptions = normalizeSubscriptions(c.subscriptions || [], c.duration_months);
                    return subscriptions.some(sub => {
                        const parts = sub.split('|');
                        const serviceName = (parts[0] || '').trim().toLowerCase();
                        if (!serviceName || (!serviceName.includes(serviceLower) && !serviceLower.includes(serviceName))) return false;
                        const startDate = parts[1] || c.purchase_date;
                        const duration = parseInt(parts[3] || String(c.duration_months || 1));
                        const toleranceUntil = parts[4] || '';
                        if (includeInactive) return true;
                        return isSubscriptionActiveNow(startDate, duration, toleranceUntil);
                    });
                })
                .sort((a, b) => normalizePhoneKey(a.phone_number).localeCompare(normalizePhoneKey(b.phone_number)) || (a.id || '').localeCompare(b.id || ''));

            const next = new Map<string, number>();
            clientsForService.forEach((serviceClient, index) => next.set(serviceClient.id, index));
            targetMap.set(serviceLower, next);
            return next;
        };

        sortedClients.forEach(client => {
            const subscriptions = normalizeSubscriptions(client.subscriptions || [], client.duration_months);
            if (subscriptions.length === 0) return;

            const serviceKeys = new Set<string>();
            subscriptions.forEach(sub => {
                const parts = sub.split('|');
                const name = (parts[0] || '').trim().toLowerCase();
                if (name) serviceKeys.add(name);
            });

            serviceKeys.forEach(serviceLower => {
                const detail = getSubscriptionDetail(subscriptions, client, serviceLower);
                if (!detail) return;

                const serviceCreds = visibleServiceCreds
                    .filter(c => matchesCredentialService(c.service, serviceLower))
                    .sort((a, b) => new Date(a.publishedAt).getTime() - new Date(b.publishedAt).getTime());
                if (serviceCreds.length === 0) return;

                const associationKey = `${client.id}::${serviceLower}`;
                const previous = credentialAssignmentSnapshot[associationKey];
                let assigned: AppCredential | undefined;
                let previousVersionNotFound = false;

                // 1. Primary source of truth: client's persistent manual_credentials
                const linkedCredId = getAssignedCredentialId(client.manual_credentials, serviceLower);
                if (linkedCredId) {
                    assigned = serviceCreds.find(c => c.id === linkedCredId);
                }

                if (!assigned && detail.isActive) {
                    const rankMap = getRankMapForService(serviceLower, false);
                    const rank = rankMap.get(client.id);
                    if (rank !== undefined) assigned = serviceCreds[rank % serviceCreds.length];
                }

                if (!assigned && previous) {
                    const byVersion = serviceCreds.find(c => getCredentialVersionKey(c) === previous.credentialVersion);
                    if (byVersion) assigned = byVersion;
                    else previousVersionNotFound = true;
                }

                if (!assigned) {
                    const shouldUseFallbackRank = detail.isActive || !previous || !previousVersionNotFound;
                    if (shouldUseFallbackRank) {
                        const fallbackRank = getRankMapForService(serviceLower, true).get(client.id);
                        if (fallbackRank !== undefined) assigned = serviceCreds[fallbackRank % serviceCreds.length];
                    }
                }

                if (!assigned) return;

                const expiryDate = calculateExpiry(detail.startDate, detail.duration);
                const daysLeft = getDaysRemaining(expiryDate);

                if (!details[assigned.id]) {
                    details[assigned.id] = {
                        versionKey: getCredentialVersionKey(assigned),
                        entries: [],
                        exitedEntries: [],
                        hasExpired: false
                    };
                }

                if (!client.deleted) {
                    const entryReason = detail.isActive
                        ? (daysLeft < 0 ? 'Ativa em tolerancia' : 'Distribuicao automatica balanceada')
                        : 'Cliente inativo (assinatura vencida)';
                    details[assigned.id].entries.push({
                        clientId: client.id,
                        name: client.client_name || 'Sem Nome',
                        phoneNumber: client.phone_number,
                        startDate: detail.startDate,
                        expiryDate,
                        daysLeft,
                        isActive: detail.isActive,
                        reason: entryReason,
                        serviceName: detail.serviceName
                    });

                    assignments[associationKey] = {
                        clientId: client.id,
                        clientName: client.client_name || 'Sem Nome',
                        phoneNumber: client.phone_number,
                        serviceLower,
                        serviceName: detail.serviceName,
                        credentialId: assigned.id,
                        credentialVersion: getCredentialVersionKey(assigned),
                        credentialPublishedAt: assigned.publishedAt,
                        expiryDateIso: expiryDate.toISOString()
                    };
                }

                if (!detail.isActive && daysLeft < 0 && !details[assigned.id].hasExpired) {
                    details[assigned.id].hasExpired = true;
                    details[assigned.id].expiredClient = { name: client.client_name || 'Sem Nome', phoneNumber: client.phone_number, expiryDate, daysLeft };
                }
            });
        });

        return { details, assignments };
    }, [clients, credentials, credentialAssignmentSnapshot, credentialExitHistory]);

    const credentialClientDetails = credentialAssignmentData.details;
    const currentCredentialAssignments = credentialAssignmentData.assignments;

    useEffect(() => {
        if (!credentialTrackingReady) return;

        const previousSnapshot = credentialAssignmentSnapshot || {};
        const currentAssignments = currentCredentialAssignments || {};
        const previousSignature = buildAssignmentSignature(previousSnapshot);
        const currentSignature = buildAssignmentSignature(currentAssignments);
        const reconcileSignature = `${previousSignature}>>${currentSignature}`;

        if (reconcileSignatureRef.current === reconcileSignature) return;
        reconcileSignatureRef.current = reconcileSignature;
        if (previousSignature === currentSignature) return;

        const nowIso = new Date().toISOString();
        const clientsById = new Map<string, ClientDBRow>();
        clients.forEach(client => clientsById.set(client.id, client));

        const getSubscriptionDetail = (client: ClientDBRow, serviceLower: string) => {
            const subscriptions = normalizeSubscriptions(client.subscriptions || [], client.duration_months);
            for (const sub of subscriptions) {
                const parts = sub.split('|');
                const name = (parts[0] || '').trim();
                if (!name) continue;
                if (!name.toLowerCase().includes(serviceLower)) continue;
                const startDate = parts[1] || client.purchase_date;
                const duration = parseInt(parts[3] || String(client.duration_months || 1));
                const toleranceUntil = parts[4] || '';
                return { startDate, duration, toleranceUntil };
            }
            return null;
        };

        const getExitInfo = (entry: CredentialAssignmentSnapshotEntry): { reason: string; expiredAt?: string } => {
            const snapshotExpiryIso = entry.expiryDateIso;
            if (snapshotExpiryIso) {
                const snapshotExpiry = new Date(snapshotExpiryIso);
                if (!Number.isNaN(snapshotExpiry.getTime())) {
                    const daysLeft = getDaysRemaining(new Date(snapshotExpiry));
                    if (daysLeft < 0) return { reason: 'Assinatura vencida', expiredAt: snapshotExpiry.toISOString() };
                }
            }

            const client = clientsById.get(entry.clientId);
            if (!client) return { reason: 'Cliente removido do banco', expiredAt: snapshotExpiryIso };

            const detail = getSubscriptionDetail(client, entry.serviceLower);
            if (!detail) {
                if (client.deleted) return { reason: 'Cliente excluido da credencial (lixeira)', expiredAt: snapshotExpiryIso };
                return { reason: 'Assinatura removida ou alterada', expiredAt: snapshotExpiryIso };
            }

            const expiryDate = calculateExpiry(detail.startDate, detail.duration);
            const expiryIso = expiryDate.toISOString();
            const daysLeft = getDaysRemaining(new Date(expiryDate));
            if (daysLeft < 0 && !isToleranceActive(detail.toleranceUntil)) return { reason: 'Assinatura vencida', expiredAt: expiryIso };
            if (daysLeft < 0 && new Date(entry.credentialPublishedAt).getTime() > expiryDate.getTime()) {
                return { reason: 'Assinatura venceu antes desta credencial', expiredAt: expiryIso };
            }
            if (client.deleted) return { reason: 'Cliente excluido da credencial (lixeira)', expiredAt: snapshotExpiryIso || expiryIso };
            return { reason: 'Sem acesso por outra regra', expiredAt: snapshotExpiryIso || expiryIso };
        };

        const nextExitHistory: Record<string, CredentialExitEntry[]> = { ...credentialExitHistory };
        let exitHistoryChanged = false;

        Object.entries(previousSnapshot).forEach(([associationKey, previousEntryRaw]) => {
            const previousEntry = previousEntryRaw as CredentialAssignmentSnapshotEntry;
            const currentEntry = currentAssignments[associationKey];
            const movedCredential = Boolean(currentEntry && currentEntry.credentialId !== previousEntry.credentialId);
            if (currentEntry && !movedCredential) return;

            const eventKey = `${associationKey}::${previousEntry.credentialVersion}::${previousEntry.assignedAt}`;
            const existing = Array.isArray(nextExitHistory[previousEntry.credentialVersion]) ? nextExitHistory[previousEntry.credentialVersion] : [];
            if (existing.some(item => item.eventKey === eventKey)) return;

            const exitInfo = movedCredential
                ? { reason: 'Movido para outra credencial', expiredAt: previousEntry.expiryDateIso }
                : getExitInfo(previousEntry);
            const event: CredentialExitEntry = {
                eventKey,
                clientId: previousEntry.clientId,
                name: previousEntry.clientName || 'Sem Nome',
                phoneNumber: previousEntry.phoneNumber,
                serviceLower: previousEntry.serviceLower,
                serviceName: previousEntry.serviceName || previousEntry.serviceLower,
                reason: exitInfo.reason,
                leftAt: nowIso,
                expiredAt: exitInfo.expiredAt
            };
            nextExitHistory[previousEntry.credentialVersion] = [event, ...existing];
            exitHistoryChanged = true;
        });

        const nextSnapshot: Record<string, CredentialAssignmentSnapshotEntry> = {};
        Object.entries(currentAssignments).forEach(([associationKey, currentEntryRaw]) => {
            const currentEntry = currentEntryRaw as CredentialAssignmentCurrentEntry;
            const previous = previousSnapshot[associationKey];
            nextSnapshot[associationKey] = {
                ...currentEntry,
                assignedAt: previous && previous.credentialVersion === currentEntry.credentialVersion ? previous.assignedAt : nowIso
            };
        });

        const snapshotChanged = buildAssignmentSignature(nextSnapshot) !== previousSignature;
        if (!snapshotChanged && !exitHistoryChanged) return;

        if (snapshotChanged) setCredentialAssignmentSnapshot(nextSnapshot);
        if (exitHistoryChanged) setCredentialExitHistory(nextExitHistory);

        (async () => {
            if (snapshotChanged) await updateHistorySetting(CREDENTIAL_ASSIGNMENT_SNAPSHOT_KEY, JSON.stringify(nextSnapshot));
            if (exitHistoryChanged) await updateHistorySetting(CREDENTIAL_EXIT_HISTORY_KEY, JSON.stringify(nextExitHistory));
        })().catch(console.error);
    }, [clients, credentialAssignmentSnapshot, credentialExitHistory, credentialTrackingReady, currentCredentialAssignments]);

    const filteredClients = useMemo<ClientDBRow[]>(() => {
        const hasSearch = clientSearch && clientSearch.trim().length > 0;

        // Step 1: Start with the right base list
        // If actively searching, include ALL clients. Otherwise, hide deleted.
        let list = hasSearch ? [...clients] : clients.filter(c => !c.deleted);

        // Step 2: Apply text search filter
        if (hasSearch) {
            const query = clientSearch.toLowerCase().trim();
            list = list.filter(c =>
                (c.phone_number && c.phone_number.includes(query)) ||
                (c.client_name && c.client_name.toLowerCase().includes(query))
            );
        }

        // Step 3: Apply category filters (always exclude deleted from category views)
        if (clientFilterStatus === 'debtor') {
            list = list.filter(c => {
                if (c.deleted) return false;
                const subs = normalizeSubscriptions(c.subscriptions || [], c.duration_months);
                return subs.some(s => getDaysRemaining(calculateExpiry(s.split('|')[1], parseInt(s.split('|')[3] || '1'))) < 0);
            });
        } else if (clientFilterStatus === 'expiring') {
            list = list.filter(c => {
                if (c.deleted) return false;
                return normalizeSubscriptions(c.subscriptions || [], c.duration_months).some(s => {
                    const parts = s.split('|');
                    const days = getDaysRemaining(calculateExpiry(parts[1], parseInt(parts[3] || '1')));
                    return days <= 5 && days >= 0;
                });
            });
        } else if (clientFilterStatus === 'tolerance') {
            list = list.filter(c => {
                if (c.deleted) return false;
                const now = new Date();
                now.setHours(0, 0, 0, 0);

                return normalizeSubscriptions(c.subscriptions || [], c.duration_months).some(s => {
                    const parts = s.split('|');
                    const toleranceDate = parts[4] ? new Date(parts[4]) : null;
                    if (!toleranceDate || Number.isNaN(toleranceDate.getTime())) return false;
                    toleranceDate.setHours(23, 59, 59, 999);
                    return toleranceDate.getTime() >= now.getTime();
                });
            });
        }

        // Step 4: Apply sorting
        if (clientFilterStatus === 'expiring') {
            list = [...list].sort((a, b) => {
                const aMeta = getExpiringSortMeta(a);
                const bMeta = getExpiringSortMeta(b);
                if (aMeta.nearestExpiryMs !== bMeta.nearestExpiryMs) return aMeta.nearestExpiryMs - bMeta.nearestExpiryMs;
                return bMeta.inclusionMs - aMeta.inclusionMs;
            });
        } else if (clientFilterStatus === 'tolerance') {
            list = [...list].sort((a, b) => {
                const now = new Date();
                now.setHours(0, 0, 0, 0);

                const getNearestToleranceMs = (client: ClientDBRow) => {
                    const toleranceDates = normalizeSubscriptions(client.subscriptions || [], client.duration_months)
                        .map((s) => {
                            const parts = s.split('|');
                            const toleranceDate = parts[4] ? new Date(parts[4]) : null;
                            if (!toleranceDate || Number.isNaN(toleranceDate.getTime())) return Number.MAX_SAFE_INTEGER;
                            toleranceDate.setHours(23, 59, 59, 999);
                            return toleranceDate.getTime() >= now.getTime() ? toleranceDate.getTime() : Number.MAX_SAFE_INTEGER;
                        })
                        .filter((ms) => ms !== Number.MAX_SAFE_INTEGER);

                    return toleranceDates.length > 0 ? Math.min(...toleranceDates) : Number.MAX_SAFE_INTEGER;
                };

                return getNearestToleranceMs(a) - getNearestToleranceMs(b);
            });
        } else if (clientSortByExpiry) {
            list = [...list].sort((a, b) => {
                const getMinDays = (c: ClientDBRow) => {
                    if (c.deleted) return 99999;
                    const subs = normalizeSubscriptions(c.subscriptions, c.duration_months);
                    if (subs.length === 0) return 9999;
                    const days = subs.map(s => getDaysRemaining(calculateExpiry(s.split('|')[1], parseInt(s.split('|')[3] || '1'))));
                    return Math.min(...days);
                };
                return getMinDays(a) - getMinDays(b);
            });
        }

        return list;
    }, [clients, clientSearch, clientFilterStatus, clientSortByExpiry]);

    const deletedClientsList = useMemo(() => {
        return clients.filter(c => c.deleted);
    }, [clients]);

    const getExpirationDate = (client: ClientDBRow) => {
        if (client.subscriptions && client.subscriptions.length > 0) {
            const subs = normalizeSubscriptions(client.subscriptions, client.duration_months);
            let maxExpiryMs = 0;
            subs.forEach(s => {
                const parts = s.split('|');
                const expiry = calculateExpiry(parts[1], parseInt(parts[3] || '1'));
                if (expiry.getTime() > maxExpiryMs) maxExpiryMs = expiry.getTime();
            });
            if (maxExpiryMs > 0) return new Date(maxExpiryMs);
        }
        if (client.game_progress?._expired_at) {
            return new Date(client.game_progress._expired_at);
        }
        try {
            const start = client.purchase_date ? new Date(client.purchase_date) : new Date(client.created_at);
            const duration = client.duration_months || 1;
            return calculateExpiry(start.toISOString(), duration);
        } catch (e) {
            return client.created_at ? new Date(client.created_at) : new Date();
        }
    };

    const getClientDeletionDate = (client: ClientDBRow): Date => {
        if (client.game_progress?._deleted_at) {
            const parsed = new Date(client.game_progress._deleted_at);
            if (!isNaN(parsed.getTime())) return parsed;
        }

        if (historyLogs && historyLogs.length > 0) {
            const cleanPhone = (client.phone_number || '').replace(/\D/g, '');
            const clientNameLower = (client.client_name || '').trim().toLowerCase();
            const matchedLog = historyLogs.find(log => {
                if (log.action !== 'Cliente Removido') return false;
                const det = (log.details || '').toLowerCase();
                if (cleanPhone && cleanPhone.length >= 8 && det.includes(cleanPhone)) return true;
                if (clientNameLower && clientNameLower.length >= 3 && det.includes(clientNameLower)) return true;
                return false;
            });
            if (matchedLog?.created_at) {
                const parsed = new Date(matchedLog.created_at);
                if (!isNaN(parsed.getTime())) return parsed;
            }
        }

        if (client.game_progress?._expired_at) {
            const parsed = new Date(client.game_progress._expired_at);
            if (!isNaN(parsed.getTime())) return parsed;
        }

        const expDate = getExpirationDate(client);
        if (expDate && !isNaN(expDate.getTime())) {
            return expDate;
        }

        if (client.purchase_date) {
            const parsed = new Date(client.purchase_date);
            if (!isNaN(parsed.getTime())) return parsed;
        }
        if (client.created_at) {
            const parsed = new Date(client.created_at);
            if (!isNaN(parsed.getTime())) return parsed;
        }

        return new Date();
    };

    const formatDeletionDateDisplay = (date: Date): string => {
        try {
            return `${date.toLocaleDateString()} às ${date.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })}`;
        } catch {
            return date.toLocaleDateString();
        }
    };

    const getDaysSinceExpiration = (expiryDate: Date) => {
        const now = new Date();
        now.setHours(0, 0, 0, 0);
        const target = new Date(expiryDate);
        target.setHours(0, 0, 0, 0);
        const diff = now.getTime() - target.getTime();
        return Math.floor(diff / (1000 * 60 * 60 * 24));
    };

    const formatDurationLapsed = (days: number) => {
        if (days <= 0) return 'Hoje';
        if (days === 1) return 'Ontem';
        if (days < 30) return `Há ${days} dias`;
        const months = Math.floor(days / 30);
        const remainingDays = days % 30;
        if (months === 1) {
            return remainingDays > 0 ? `Há 1 mês e ${remainingDays} dias` : 'Há 1 mês';
        }
        return remainingDays > 0 ? `Há ${months} meses e ${remainingDays} dias` : `Há ${months} meses`;
    };

    const getPromotionSentAt = (client: ClientDBRow) => {
        const sentAt = client.game_progress?._promo_whatsapp_last_at;
        return sentAt ? String(sentAt) : '';
    };

    const buildPromotionMessage = (
        client: ClientDBRow,
        services: string[],
        expiryDate: Date,
        daysSince: number,
        deletionDate?: Date,
        daysSinceDeletion?: number
    ) => {
        const resolvedDeletionDate = deletionDate || getClientDeletionDate(client);
        const resolvedDaysDeletion = daysSinceDeletion !== undefined ? daysSinceDeletion : getDaysSinceExpiration(resolvedDeletionDate);

        const replacements: Record<string, string> = {
            nome: client.client_name || 'Dorameira',
            servicos: services.join(', '),
            data_vencimento: expiryDate.toLocaleDateString(),
            tempo_sem_renovar: formatDurationLapsed(daysSince),
            data_exclusao: resolvedDeletionDate.toLocaleDateString(),
            tempo_excluido: formatDurationLapsed(resolvedDaysDeletion),
            whatsapp: client.phone_number
        };

        return promoMessageTemplate.replace(/\{(nome|servicos|data_vencimento|tempo_sem_renovar|data_exclusao|tempo_excluido|whatsapp)\}/g, (_, key: string) => {
            return replacements[key] || '';
        });
    };

    const getLastServices = (client: ClientDBRow): string[] => {
        if (client.subscriptions && client.subscriptions.length > 0) {
            return normalizeSubscriptions(client.subscriptions, client.duration_months).map(s => s.split('|')[0]);
        }
        if (client.game_progress?._last_services && client.game_progress._last_services.length > 0) {
            return client.game_progress._last_services;
        }
        if (client.game_progress?._charge_whatsapp_services && client.game_progress._charge_whatsapp_services.length > 0) {
            return client.game_progress._charge_whatsapp_services;
        }
        return ['Viki Pass'];
    };

    const loginSearchResults = useMemo(() => {
        if (!loginSearchQuery || loginSearchQuery.length < 2) return [];
        const query = loginSearchQuery.toLowerCase();
        const matchedClients = clients.filter(c =>
            !c.deleted &&
            ((c.client_name?.toLowerCase().includes(query)) || (c.phone_number.includes(query)))
        );
        const rankMapByService = new Map<string, Map<string, number>>();
        const getRankMapForService = (serviceLower: string) => {
            const cached = rankMapByService.get(serviceLower);
            if (cached) return cached;

            const clientsForThisService = clients
                .filter(c => {
                    if (c.deleted) return false;
                    const subscriptions = normalizeSubscriptions(c.subscriptions || [], c.duration_months);
                    return subscriptions.some(sub => {
                        const parts = sub.split('|');
                        const serviceName = (parts[0] || '').trim().toLowerCase();
                        if (!serviceName || (!serviceName.includes(serviceLower) && !serviceLower.includes(serviceName))) return false;
                        const startDate = parts[1] || c.purchase_date;
                        const duration = parseInt(parts[3] || String(c.duration_months || 1));
                        const toleranceUntil = parts[4] || '';
                        return isSubscriptionActiveNow(startDate, duration, toleranceUntil);
                    });
                })
                .sort((a, b) => normalizePhoneKey(a.phone_number).localeCompare(normalizePhoneKey(b.phone_number)) || (a.id || '').localeCompare(b.id || ''));

            const map = new Map<string, number>();
            clientsForThisService.forEach((serviceClient, index) => map.set(serviceClient.id, index));
            rankMapByService.set(serviceLower, map);
            return map;
        };

        return matchedClients.map(client => {
            const subs = normalizeSubscriptions(client.subscriptions || [], client.duration_months);
            const subAccesses = subs.map(sub => {
                const parts = sub.split('|');
                const serviceName = parts[0].trim();
                const serviceLower = serviceName.toLowerCase();
                const expiry = calculateExpiry(parts[1], parseInt(parts[3] || '1'));
                const daysLeft = getDaysRemaining(expiry);
                const serviceCreds = credentials
                    .filter(c => c.isVisible && !(c.email || '').toLowerCase().includes('demo') && matchesCredentialService(c.service, serviceLower))
                    .sort((a, b) => new Date(a.publishedAt).getTime() - new Date(b.publishedAt).getTime());

                let assignedLogin = "Não vinculada";
                let assignedPassword = "-";
                if (serviceCreds.length > 0) {
                    const linkedCredId = getAssignedCredentialId(client.manual_credentials, serviceLower);
                    const assignedCred = linkedCredId ? serviceCreds.find(c => c.id === linkedCredId) : null;
                    if (assignedCred) {
                        assignedLogin = assignedCred.email;
                        assignedPassword = assignedCred.password || "-";
                    } else {
                        const rank = getRankMapForService(serviceLower).get(client.id);
                        if (rank !== undefined) {
                            const credIndex = rank % serviceCreds.length;
                            assignedLogin = serviceCreds[credIndex].email;
                            assignedPassword = serviceCreds[credIndex].password || "-";
                        }
                    }
                }
                const hasCredential = assignedLogin !== "Não vinculada" && assignedPassword !== "-";
                return { serviceName, serviceLower, login: assignedLogin, password: assignedPassword, hasCredential, daysLeft, isExpired: daysLeft < 0 };
            });
            return { clientId: client.id, clientName: client.client_name || "Sem Nome", phoneNumber: client.phone_number, accesses: subAccesses };
        });
    }, [clients, credentials, loginSearchQuery]);

    const adminVikiTvCurrentStep = useMemo(() => {
        if (adminVikiTvSteps.length === 0) return null;

        const runningStep = adminVikiTvSteps.find((step) => step.status === 'running');
        if (runningStep) return runningStep;

        const failedStep = [...adminVikiTvSteps].reverse().find((step) => step.status === 'failed');
        if (failedStep) return failedStep;

        const pendingStep = adminVikiTvSteps.find((step) => step.status === 'pending');
        if (pendingStep) return pendingStep;

        const lastSuccessStep = [...adminVikiTvSteps].reverse().find((step) => step.status === 'success');
        return lastSuccessStep || adminVikiTvSteps[0];
    }, [adminVikiTvSteps]);

    const adminVikiTvProgressMessage = useMemo(
        () => getFriendlyProgressMessage(adminVikiTvExecutionStatus, adminVikiTvCurrentStep),
        [adminVikiTvExecutionStatus, adminVikiTvCurrentStep]
    );
    const getAdminVikiTvDisplayMessage = (executionStatus: VikiTvUiExecutionStatus, message: string, steps?: VikiTvAutomationStep[]) => {
        if (executionStatus === 'failed') {
            const failedStep = [...(steps || [])].reverse().find((step) => step.status === 'failed');
            if (failedStep?.details?.trim()) return failedStep.details.trim();
        }
        return message;
    };
    const isAdminVikiTvProcessing = isSubmittingAdminVikiTv || adminVikiTvExecutionStatus === 'queued' || adminVikiTvExecutionStatus === 'running';

    const openAdminVikiTvModal = (target: {
        clientId: string;
        clientName: string;
        phoneNumber: string;
        serviceName: string;
        credentialEmail: string;
        credentialPassword: string;
    }) => {
        setAdminVikiTvTarget(target);
        setSelectedAdminVikiTvModel(null);
        setAdminVikiTvCode('');
        setAdminVikiTvError(null);
        setAdminVikiTvBackendMessage(null);
        setIsSubmittingAdminVikiTv(false);
        setAdminVikiTvRequestId(null);
        setAdminVikiTvExecutionStatus('idle');
        setAdminVikiTvSteps([]);
        setShowAdminVikiTvModal(true);
    };

    const closeAdminVikiTvModal = () => {
        setShowAdminVikiTvModal(false);
        setAdminVikiTvTarget(null);
        setSelectedAdminVikiTvModel(null);
        setAdminVikiTvCode('');
        setAdminVikiTvError(null);
        setAdminVikiTvBackendMessage(null);
        setIsSubmittingAdminVikiTv(false);
        setAdminVikiTvRequestId(null);
        setAdminVikiTvExecutionStatus('idle');
        setAdminVikiTvSteps([]);
    };

    const isAdminIqiyiTarget = Boolean(adminVikiTvTarget?.serviceName?.toLowerCase().includes('iqiyi'));

    const handleAdminVikiTvCodeChange = (value: string) => {
        if (isAdminIqiyiTarget) {
            setAdminVikiTvCode(String(value || '').replace(/[^a-zA-Z0-9]/g, '').slice(0, 8));
        } else {
            setAdminVikiTvCode(normalizeVikiCodeInput(value));
        }
        if (adminVikiTvError) setAdminVikiTvError(null);
    };

    const handleStartAdminVikiTvFlow = async () => {
        if (!adminVikiTvTarget) {
            setAdminVikiTvError('Selecione um acesso valido antes de continuar.');
            return;
        }

        if (isAdminVikiTvProcessing) {
            setAdminVikiTvError('Aguarde esta tentativa terminar antes de tentar novamente.');
            return;
        }

        if (!isAdminIqiyiTarget && !selectedAdminVikiTvModel) {
            setAdminVikiTvError('Escolha o modelo da TV para continuar.');
            return;
        }

        if (isAdminIqiyiTarget) {
            if (!/^[a-zA-Z0-9]{4,8}$/.test(adminVikiTvCode.trim())) {
                setAdminVikiTvError('Digite o codigo da TV (ex: 6 caracteres).');
                return;
            }
        } else if (!isValidVikiTvCode(adminVikiTvCode)) {
            setAdminVikiTvError('Digite o codigo da TV com 6 digitos (letras e numeros).');
            return;
        }

        const tvOption = isAdminIqiyiTarget ? null : VIKI_TV_OPTIONS.find(option => option.id === selectedAdminVikiTvModel);
        if (!isAdminIqiyiTarget && !tvOption) {
            setAdminVikiTvError('Modelo de TV invalido.');
            return;
        }

        if (!adminVikiTvTarget.credentialEmail || !adminVikiTvTarget.credentialPassword) {
            setAdminVikiTvError('Este acesso nao possui credenciais validas para automacao.');
            return;
        }

        const submittedAt = new Date().toISOString();
        const initialSteps: VikiTvAutomationStep[] = [
            { key: 'validation', label: 'Validacao dos dados', status: 'success', updatedAt: submittedAt },
            { key: 'request', label: 'Envio da solicitacao de automacao', status: 'running', updatedAt: submittedAt },
            { key: 'login', label: isAdminIqiyiTarget ? 'Login automatico na IQIYI' : 'Login automatico na Viki', status: 'pending' },
            { key: 'code', label: 'Insercao do codigo informado', status: 'pending' },
            { key: 'logout', label: isAdminIqiyiTarget ? 'Finalizacao' : 'Logout e finalizacao', status: 'pending' }
        ];

        try {
            setIsSubmittingAdminVikiTv(true);
            setAdminVikiTvError(null);
            setAdminVikiTvBackendMessage(null);
            setAdminVikiTvExecutionStatus('running');
            setAdminVikiTvSteps(initialSteps);
            setAdminVikiTvRequestId(null);

            const response = isAdminIqiyiTarget
                ? await submitIqiyiTvAutomationRequest({
                    phoneNumber: adminVikiTvTarget.phoneNumber,
                    clientName: adminVikiTvTarget.clientName,
                    serviceName: adminVikiTvTarget.serviceName,
                    tvCode: adminVikiTvCode.trim(),
                    credentialEmail: adminVikiTvTarget.credentialEmail,
                    credentialPassword: adminVikiTvTarget.credentialPassword
                })
                : await submitVikiTvAutomationRequest({
                    phoneNumber: adminVikiTvTarget.phoneNumber,
                    clientName: adminVikiTvTarget.clientName,
                    serviceName: adminVikiTvTarget.serviceName,
                    tvModel: selectedAdminVikiTvModel!,
                    tvUrl: tvOption!.url,
                    tvCode: adminVikiTvCode,
                    credentialEmail: adminVikiTvTarget.credentialEmail,
                    credentialPassword: adminVikiTvTarget.credentialPassword
                });

            setAdminVikiTvRequestId(response.requestId);
            setAdminVikiTvExecutionStatus(response.executionStatus);
            setAdminVikiTvSteps(response.steps && response.steps.length > 0 ? response.steps : initialSteps);
            setAdminVikiTvBackendMessage(getAdminVikiTvDisplayMessage(response.executionStatus, response.message, response.steps));
            setAdminVikiTvCode('');
        } catch (error) {
            console.error('Erro ao iniciar automacao TV no admin:', error);
            setAdminVikiTvBackendMessage('Nao foi possivel iniciar a conexao agora.');
            setAdminVikiTvExecutionStatus('failed');
            setAdminVikiTvSteps(prev => prev.length > 0
                ? prev.map(step => step.key === 'request'
                    ? { ...step, status: 'failed', details: 'Erro no envio da solicitacao', updatedAt: new Date().toISOString() }
                    : step)
                : [{ key: 'request', label: 'Envio da solicitacao de automacao', status: 'failed', details: 'Erro no envio da solicitacao', updatedAt: new Date().toISOString() }]
            );
        } finally {
            setIsSubmittingAdminVikiTv(false);
        }
    };

    useEffect(() => {
        if (!showAdminVikiTvModal || !adminVikiTvRequestId) return;
        if (VIKI_TV_TERMINAL_STATUSES.has(adminVikiTvExecutionStatus) || adminVikiTvExecutionStatus === 'idle') return;

        let isActive = true;
        let inFlight = false;
        let timerId: number | undefined;

        const pollStatus = async () => {
            if (!isActive || inFlight) return;
            inFlight = true;

            try {
                const status = adminVikiTvRequestId.startsWith('iqiyi-tv-')
                    ? await getIqiyiTvAutomationStatus(adminVikiTvRequestId)
                    : await getVikiTvAutomationStatus(adminVikiTvRequestId);
                if (!isActive || !status) return;

                setAdminVikiTvExecutionStatus(status.executionStatus);
                if (status.steps?.length > 0) setAdminVikiTvSteps(status.steps);
                setAdminVikiTvBackendMessage(getAdminVikiTvDisplayMessage(status.executionStatus, status.message, status.steps));

                if (status.executionStatus === 'success' || status.executionStatus === 'failed') {
                    setAdminVikiTvError(null);
                }

                if (VIKI_TV_TERMINAL_STATUSES.has(status.executionStatus) && timerId) {
                    isActive = false;
                    window.clearInterval(timerId);
                }
            } finally {
                inFlight = false;
            }
        };

        void pollStatus();
        timerId = window.setInterval(() => {
            void pollStatus();
        }, 5000);

        return () => {
            isActive = false;
            if (timerId) window.clearInterval(timerId);
        };
    }, [showAdminVikiTvModal, adminVikiTvRequestId, adminVikiTvExecutionStatus]);

    const updateAdminVikiPasswordJob = (
        credentialId: string,
        updater: (job: AdminVikiPasswordCredentialJob) => AdminVikiPasswordCredentialJob
    ) => {
        setAdminVikiPasswordJobs((previous) => previous.map((job) => (
            job.credentialId === credentialId ? updater(job) : job
        )));
    };

    const handleToggleAdminVikiPasswordCredential = (credentialId: string) => {
        if (isAdminVikiPasswordProcessing) return;
        setAdminVikiPasswordSelection((prev) => ({ ...prev, [credentialId]: !prev[credentialId] }));
        if (adminVikiPasswordError) setAdminVikiPasswordError(null);
    };

    const handleSelectAllAdminVikiPasswordCredentials = () => {
        if (isAdminVikiPasswordProcessing) return;
        const next: Record<string, boolean> = {};
        adminVikiPasswordCandidates.forEach((credential) => {
            next[credential.id] = true;
        });
        setAdminVikiPasswordSelection(next);
        if (adminVikiPasswordError) setAdminVikiPasswordError(null);
    };

    const handleClearAdminVikiPasswordSelection = () => {
        if (isAdminVikiPasswordProcessing) return;
        setAdminVikiPasswordSelection({});
    };

    const handleStartAdminVikiPasswordFlow = async () => {
        if (isAdminVikiPasswordProcessing) {
            setAdminVikiPasswordError('Aguarde o ciclo atual terminar antes de iniciar outro.');
            return;
        }

        const newPassword = adminVikiPasswordNewPassword.trim();
        if (!newPassword) {
            setAdminVikiPasswordError('Informe a nova senha que sera aplicada nas credenciais selecionadas.');
            return;
        }

        const selectedCredentials = adminVikiPasswordCandidates.filter((credential) => !!adminVikiPasswordSelection[credential.id]);
        if (selectedCredentials.length === 0) {
            setAdminVikiPasswordError('Selecione ao menos uma credencial Viki para alterar.');
            return;
        }

        const processStartedAt = new Date().toISOString();
        const initialJobs: AdminVikiPasswordCredentialJob[] = selectedCredentials.map((credential) => ({
            credentialId: credential.id,
            credentialEmail: credential.email,
            serviceName: credential.service,
            requestId: null,
            executionStatus: 'idle',
            message: 'Aguardando execucao.',
            steps: [],
            startedAt: processStartedAt,
            dbUpdated: false
        }));

        setIsAdminVikiPasswordProcessing(true);
        setAdminVikiPasswordError(null);
        setAdminVikiPasswordSummary(null);
        setAdminVikiPasswordJobs(initialJobs);

        let successCount = 0;
        let failedCount = 0;
        let dbSyncFailures = 0;

        try {
            for (const credential of selectedCredentials) {
                let targetPassword = adminVikiPasswordNewPassword.trim();

                if (adminVikiPasswordIsAuto) {
                    // Logica eudorama00-99
                    const currentPass = (credential.password || '').toLowerCase();
                    const match = currentPass.match(/eudorama(\d+)/);
                    if (match) {
                        const currentNum = parseInt(match[1]);
                        const nextNum = (currentNum + 1) > 99 ? 1 : (currentNum + 1);
                        targetPassword = `eudorama${nextNum.toString().padStart(2, '0')}`;
                    } else {
                        targetPassword = 'eudorama01';
                    }
                }

                updateAdminVikiPasswordJob(credential.id, (job) => ({
                    ...job,
                    executionStatus: 'running',
                    message: `Enviando solicitacao (Nova Senha: ${targetPassword})...`,
                    startedAt: new Date().toISOString()
                }));

                try {
                    const response = await submitVikiPasswordAutomationRequest({
                        credentialEmail: credential.email,
                        currentPassword: credential.password,
                        newPassword: targetPassword
                    });

                    const newPasswordUsed = targetPassword; // Captura para o salvamento posterior

                    let finalStatus: VikiPasswordUiExecutionStatus = response.executionStatus;
                    let finalMessage = response.message || null;
                    let finalSteps = response.steps || [];

                    updateAdminVikiPasswordJob(credential.id, (job) => ({
                        ...job,
                        requestId: response.requestId,
                        executionStatus: finalStatus,
                        message: finalMessage,
                        steps: finalSteps
                    }));

                    if (!VIKI_PASSWORD_TERMINAL_STATUSES.has(finalStatus)) {
                        let finished = false;

                        for (let attempt = 0; attempt < 72; attempt += 1) {
                            await waitMs(5000);
                            const status = await getVikiPasswordAutomationStatus(response.requestId);
                            if (!status) continue;

                            finalStatus = status.executionStatus;
                            if (status.message) finalMessage = status.message;
                            if (status.steps?.length > 0) finalSteps = status.steps;

                            updateAdminVikiPasswordJob(credential.id, (job) => ({
                                ...job,
                                executionStatus: finalStatus,
                                message: finalMessage,
                                steps: finalSteps
                            }));

                            if (VIKI_PASSWORD_TERMINAL_STATUSES.has(finalStatus)) {
                                finished = true;
                                break;
                            }
                        }

                        if (!finished && !VIKI_PASSWORD_TERMINAL_STATUSES.has(finalStatus)) {
                            finalStatus = 'failed';
                            finalMessage = 'Tempo limite ao aguardar o status final da automacao.';

                            if (finalSteps.length > 0) {
                                const now = new Date().toISOString();
                                finalSteps = finalSteps.map((step) => (
                                    step.status === 'running' ? { ...step, status: 'failed', details: 'Timeout ao aguardar conclusao', updatedAt: now } : step
                                ));
                            }

                            updateAdminVikiPasswordJob(credential.id, (job) => ({
                                ...job,
                                executionStatus: 'failed',
                                message: finalMessage,
                                steps: finalSteps
                            }));
                        }
                    }

                    if (finalStatus === 'success') {
                        const localNewPassword = targetPassword; // Usa o targetPassword calculado no inicio do loop
                        const savedId = await saveCredential({
                            ...credential,
                            password: localNewPassword,
                            publishedAt: credential.publishedAt
                        });

                        if (!savedId) {
                            failedCount += 1;
                            dbSyncFailures += 1;
                            updateAdminVikiPasswordJob(credential.id, (job) => ({
                                ...job,
                                executionStatus: 'failed',
                                message: 'Senha alterada na Viki, mas falhou ao atualizar a credencial no painel admin.',
                                finishedAt: new Date().toISOString(),
                                dbUpdated: false
                            }));
                            continue;
                        }

                        // Atualiza o estado local mantendo publishedAt intacto (ciclo de cobrança vem do histórico)
                        setCredentials(prev => prev.map(c => c.id === credential.id ? { ...c, password: localNewPassword } : c));

                        successCount += 1;
                        updateAdminVikiPasswordJob(credential.id, (job) => ({
                            ...job,
                            executionStatus: 'success',
                            message: 'Senha alterada na Viki e atualizada no painel admin.',
                            finishedAt: new Date().toISOString(),
                            dbUpdated: true
                        }));
                        continue;
                    }

                    failedCount += 1;
                    updateAdminVikiPasswordJob(credential.id, (job) => ({
                        ...job,
                        executionStatus: 'failed',
                        message: finalMessage || 'A automacao nao concluiu com sucesso.',
                        steps: finalSteps,
                        finishedAt: new Date().toISOString(),
                        dbUpdated: false
                    }));
                } catch (error: any) {
                    failedCount += 1;
                    updateAdminVikiPasswordJob(credential.id, (job) => ({
                        ...job,
                        executionStatus: 'failed',
                        message: error?.message || 'Erro inesperado ao processar esta credencial.',
                        finishedAt: new Date().toISOString(),
                        dbUpdated: false
                    }));
                }
            }

            setAdminVikiPasswordSummary(
                `Processo finalizado: ${successCount} sucesso(s), ${failedCount} falha(s)${dbSyncFailures > 0 ? `, ${dbSyncFailures} falha(s) ao atualizar painel` : ''}.`
            );

            if (successCount > 0) {
                await loadData();
            }
        } finally {
            setIsAdminVikiPasswordProcessing(false);
        }
    };

    const handleSaveClient = async () => {
        if (!clientForm.phone_number) return;
        setSavingClient(true);
        const normalizedFormSubs = normalizeSubscriptions(clientForm.subscriptions || [], clientForm.duration_months || 1);
        const existingClient = clientForm.id ? clients.find((client) => client.id === clientForm.id) : null;
        const renewedServices = existingClient
            ? getServicesWithUpdatedStartDate(
                normalizeSubscriptions(existingClient.subscriptions || [], existingClient.duration_months || 1),
                normalizedFormSubs
            )
            : [];

        const chargeTrackingPatch = renewedServices.length > 0
            ? buildChargeTrackingPatchAfterRenewal(
                { ...(existingClient || clientForm), subscriptions: normalizedFormSubs },
                renewedServices
            )
            : {};

        const autoAssignedManual = await autoAssignClientCredentials(
            normalizedFormSubs,
            clientForm.manual_credentials,
            clients
        );

        const payloadToSave: Partial<ClientDBRow> = {
            ...clientForm,
            subscriptions: normalizedFormSubs,
            manual_credentials: autoAssignedManual,
            ...chargeTrackingPatch
        };

        const { success, msg } = await saveClientToDB(payloadToSave);
        if (success) {
            setClientModalOpen(false);
            loadData();
        } else {
            alert("Erro ao salvar: " + msg);
        }
        setSavingClient(false);
    };

    const handleSoftDeleteClient = async (client: ClientDBRow) => {
        if (!confirm(`Mover ${client.client_name || client.phone_number} para a lixeira?`)) return;
        setLoading(true);
        const nextProgress = {
            ...(client.game_progress || {}),
            _deleted_at: client.game_progress?._deleted_at || new Date().toISOString(),
            _manual_deleted: true
        };
        const { success, msg } = await saveClientToDB({ ...client, deleted: true, game_progress: nextProgress });
        if (success) {
            loadData();
        } else {
            alert("Erro ao mover para lixeira: " + msg);
        }
        setLoading(false);
    };

    const handleRestoreClient = async (client: ClientDBRow) => {
        setLoading(true);
        const nextProgress = { ...(client.game_progress || {}) };
        delete (nextProgress as any)._manual_deleted;
        delete (nextProgress as any)._deleted_at;
        const { success, msg } = await saveClientToDB({ ...client, deleted: false, game_progress: nextProgress });
        if (success) {
            loadData();
        } else {
            alert("Erro ao restaurar: " + msg);
        }
        setLoading(false);
    };

    const [permanentDeleteTarget, setPermanentDeleteTarget] = useState<ClientDBRow | null>(null);
    const [deletingPermanent, setDeletingPermanent] = useState(false);

    const handleConfirmPermanentDelete = async () => {
        if (!permanentDeleteTarget?.id) return;
        setDeletingPermanent(true);
        const { success, msg } = await deleteClientPermanently(permanentDeleteTarget.id);
        setDeletingPermanent(false);
        if (success) {
            if (clientModalOpen && clientForm.id === permanentDeleteTarget.id) {
                setClientModalOpen(false);
            }
            setPermanentDeleteTarget(null);
            loadData();
        } else {
            alert("Erro ao excluir permanentemente: " + msg);
        }
    };

    const handleSaveCred = async () => {
        if (!credForm.email || !credForm.password) return;
        setLoading(true);
        const existing = credForm.id ? credentials.find(c => c.id === credForm.id) : null;
        let publishedAt = credForm.publishedAt || new Date().toISOString();
        if (existing) {
            const emailChanged = existing.email !== credForm.email;
            const passwordChanged = existing.password !== credForm.password;
            const isVikiCred = (credForm.service || existing.service || '').toLowerCase().includes('viki');
            if ((emailChanged || passwordChanged) && !isVikiCred) {
                publishedAt = new Date().toISOString();
            } else if (!credForm.publishedAt) {
                publishedAt = existing.publishedAt;
            }
        }
        await saveCredential({ ...(credForm as AppCredential), publishedAt });
        const rebalance = getLastCredentialRebalanceResult();
        setCredModalOpen(false);
        await loadData();
        setLoading(false);
        if (rebalance && (rebalance.movedCount > 0 || rebalance.assignedUnassignedCount > 0)) {
            alert(
                `✅ Conta salva e clientes remanejados automaticamente!\n\n` +
                `• ${rebalance.movedCount} cliente(s) transferido(s) de contas lotadas/superlotadas\n` +
                `• ${rebalance.assignedUnassignedCount} cliente(s) sem conta vinculados\n` +
                `• Média atual em ${rebalance.service}: ${rebalance.averageTarget} cliente(s) ativo(s) por conta`
            );
        }
    };

    const handleRenewSmart = async (client: ClientDBRow, subIndex: number) => {
        const subs = normalizeSubscriptions(client.subscriptions, client.duration_months);
        const parts = subs[subIndex].split('|');
        const serviceName = parts[0];
        const months = parseInt(parts[3] || '1');
        const nextStartDate = calculateExpiry(parts[1], months);
        const nextIso = nextStartDate.toISOString();
        subs[subIndex] = `${serviceName}|${nextIso}|0|${months}||${nextIso}`;
        const chargeTrackingPatch = buildChargeTrackingPatchAfterRenewal({ ...client, subscriptions: subs }, [serviceName]);
        await saveClientToDB({ ...client, subscriptions: subs, ...chargeTrackingPatch });
        loadData();
    };

    const handleModalSmartRenew = (subIndex: number) => {
        const currentSubs = [...((clientForm.subscriptions as string[] | undefined) || [])];
        if (!currentSubs[subIndex]) return;
        const parts = currentSubs[subIndex].split('|');
        const serviceName = parts[0];
        const months = parseInt(parts[3] || '1');
        const nextStartDate = calculateExpiry(parts[1], months);
        const nextIso = nextStartDate.toISOString();
        currentSubs[subIndex] = `${serviceName}|${nextIso}|0|${months}||${nextIso}`;
        setClientForm({ ...clientForm, subscriptions: currentSubs });
    };

    // Add days to a subscription in the modal form (works for any subscription, not just expired)
    const handleModalAddDays = (subIndex: number, daysToAdd: number) => {
        if (!daysToAdd || daysToAdd <= 0) return;
        const currentSubs = [...((clientForm.subscriptions as string[] | undefined) || [])];
        if (!currentSubs[subIndex]) return;

        const parts = currentSubs[subIndex].split('|');
        const currentStartDate = new Date(parts[1]);

        // Add days to the expiry by adjusting the start date forward
        // This effectively extends the subscription period
        const newStartDate = new Date(currentStartDate);
        newStartDate.setDate(newStartDate.getDate() + daysToAdd);

        // Preserve original payment date (6th field) - this is the key for renewal calculations
        const originalPaymentDate = parts[5] || parts[1];
        currentSubs[subIndex] = `${parts[0]}|${newStartDate.toISOString()}|${parts[2]}|${parts[3] || '1'}|${parts[4] || ''}|${originalPaymentDate}`;
        setClientForm({ ...clientForm, subscriptions: currentSubs });
    };

    const handleAddTolerance = async (client: ClientDBRow, subIndex: number, days: number = 3) => {
        const subs = normalizeSubscriptions(client.subscriptions, client.duration_months);
        const parts = subs[subIndex].split('|');
        // parts: [0]Service, [1]Date, [2]Status, [3]Duration, [4]Tolerance, [5]OriginalPaymentDate

        const now = new Date();
        const newToleranceDate = new Date(now);
        newToleranceDate.setDate(now.getDate() + days);

        // Preserve other fields including original payment date, update tolerance (5th index)
        subs[subIndex] = `${parts[0]}|${parts[1]}|${parts[2]}|${parts[3] || '1'}|${newToleranceDate.toISOString()}|${parts[5] || parts[1]}`;

        await saveClientToDB({ ...client, subscriptions: subs });
        alert(`Tolerância de ${days} dias adicionada com sucesso!`);
        loadData();
    };

    const handleResetProjection = () => {
        if (!isConfirmingReset) {
            setIsConfirmingReset(true);
            setTimeout(() => setIsConfirmingReset(false), 4000);
        } else {
            const now = Date.now();
            setProjectionMonths(1);
            setStatsReferenceDate(now);
            localStorage.setItem('admin_stats_reference', now.toString());
            setIsConfirmingReset(false);
        }
    };

    const handleDownloadBackup = () => {
        if (clients.length === 0) return alert("Nenhum dado para baixar.");
        const dataStr = JSON.stringify(clients, null, 2);
        const blob = new Blob([dataStr], { type: 'application/json' });
        const url = URL.createObjectURL(blob);
        const link = document.createElement('a');
        link.href = url;
        link.download = `backup_eudorama_clientes_${new Date().toISOString().split('T')[0]}.json`;
        document.body.appendChild(link);
        link.click();
        document.body.removeChild(link);
        URL.revokeObjectURL(url);
    };

    const handleImportBackup = async (e: React.ChangeEvent<HTMLInputElement>) => {
        const file = e.target.files?.[0];
        if (!file) return;
        if (!confirm("Isso atualizará os dados existentes. Deseja continuar?")) return;
        setLoading(true);
        const reader = new FileReader();
        reader.onload = async (event) => {
            try {
                const importedData = JSON.parse(event.target?.result as string);
                if (Array.isArray(importedData)) {
                    const { error } = await supabase.from('clients').upsert(importedData);
                    if (error) throw error;
                    alert(`Sucesso! ${importedData.length} registros importados.`);
                    loadData();
                } else { alert("Formato de arquivo inválido."); }
            } catch (err: any) { alert("Erro ao importar: " + err.message); }
            setLoading(false);
        };
        reader.readAsText(file);
        e.target.value = '';
    };

    // --- HISTORY LOGIC ---

    const loadHistory = async () => {
        setHistoryLoading(true);
        const logs = await getHistoryLogs();
        const settings = await getHistorySettings();
        setHistoryLogs(logs);
        if (settings['retention_days']) setRetentionDays(settings['retention_days']);
        setHistoryLoading(false);
    };

    const handleSaveRetention = async (days: string) => {
        setRetentionDays(days);
        await updateHistorySetting('retention_days', days);
        await enforceHistoryRetention();
        loadHistory(); // Reload to show effect of cleanup immediately if any
        alert(`Histórico será mantido por ${days} dias.`);
    };

    const handleClearHistory = async () => {
        if (!confirm("Tem certeza que deseja apagar TODO o histórico? Essa ação é irreversível.")) return;
        setHistoryLoading(true);
        const success = await clearHistoryLogs();
        if (success) {
            setHistoryLogs([]);
            alert("Histórico apagado com sucesso.");
        } else {
            alert("Erro ao apagar histórico.");
        }
        setHistoryLoading(false);
    };

    useEffect(() => {
        if (activeTab === 'history') {
            loadHistory();
        }
    }, [activeTab]);

    useEffect(() => {
        // Enforce on mount once
        enforceHistoryRetention();
    }, []);

    const sendWhatsAppMessage = async (
        phone: string,
        name: string,
        service: string,
        expiryDate: Date,
        client?: Partial<ClientDBRow>,
        subscriptionStartAt?: string
    ) => {
        const cleanPhone = phone.replace(/\D/g, '');
        const daysLeft = getDaysRemaining(expiryDate);
        const rawName = String(name || '').trim();
        const displayName =
            rawName && rawName.toLowerCase() !== 'null' && rawName.toLowerCase() !== 'sem nome'
                ? rawName
                : 'Dorameira';
        const formattedDate = expiryDate.toLocaleDateString('pt-BR');
        const standardPrice = getServicePrice(service, client?.duration_months || 1);
        const precoFmt = standardPrice > 0 ? `R$ ${standardPrice.toFixed(2).replace('.', ',')}` : 'o valor padrão do seu plano';

        const pixAndPromoNote =
            `\n\n💜 *Chave Pix (CPF):* 02446198325 (Orion Saimon)` +
            `\n✨ *Observação:* Se esse valor não estiver certinho para o seu caso por você ter entrado em alguma promoção, é só me explicar por aqui que eu verifico o seu último pagamento no meu banco com todo carinho! Se você já realizou o pagamento, pode desconsiderar este recadinho. Qualquer dúvida, estou sempre à disposição! 🌸🍿`;
        let message = '';
        if (daysLeft < 0) {
            message = `Olá, ${displayName}! Tudo bem com você? 🌸 Passando com carinho porque vimos aqui no sistema que o período da sua assinatura do *${service}* completou o ciclo no dia *${formattedDate}* (valor padrão no sistema: *${precoFmt}*). Sabemos como a rotina é corrida, então deixei os dados abaixo caso você deseje manter seu acesso ativo para continuar assistindo seus doramas!${pixAndPromoNote}`;
        } else if (daysLeft === 0) {
            message = `Olá, ${displayName}! Tudo bem com você? 🌸 Passando com todo carinho para avisar que hoje (*${formattedDate}*) é o dia da renovação da sua assinatura do *${service}* (valor padrão no sistema: *${precoFmt}*), caso você queira continuar acompanhando seus doramas favoritos sem interrupção!${pixAndPromoNote}`;
        } else if (daysLeft === 1) {
            message = `Olá, ${displayName}! Tudo bem com você? ✨ Passando com carinho só para deixar um lembrete amigável de que o ciclo da sua assinatura do *${service}* renova amanhã, dia *${formattedDate}* (valor padrão no sistema: *${precoFmt}*). É só para você ficar tranquila e se organizar com calma!${pixAndPromoNote}`;
        } else {
            message = `Olá, ${displayName}! Tudo bem com você? ✨ Passando com carinho só para deixar um lembrete amigável de que o ciclo da sua assinatura do *${service}* renova no dia *${formattedDate}*, daqui a ${daysLeft} dias (valor padrão no sistema: *${precoFmt}*). É só para você ficar tranquila e se organizar com calma!${pixAndPromoNote}`;
        }

        window.open(`https://wa.me/55${cleanPhone}?text=${encodeURIComponent(message)}`, '_blank');

        if (!client?.id || !client.phone_number) return;

        const nowIso = new Date().toISOString();
        const currentProgress = client.game_progress || {};
        const previousServices = Array.isArray(currentProgress._charge_whatsapp_services) ? currentProgress._charge_whatsapp_services : [];
        const previousEntries = parseChargeWhatsappEntries(currentProgress._charge_whatsapp_entries);
        const serviceKey = normalizeServiceKey(service);
        if (serviceKey) {
            previousEntries[serviceKey] = {
                service,
                chargedAt: nowIso,
                subscriptionStartAt: String(subscriptionStartAt || '').trim()
            };
        }
        const nextProgress = {
            ...currentProgress,
            _charge_whatsapp_last_at: nowIso,
            _charge_whatsapp_last_service: service,
            _charge_whatsapp_services: Array.from(new Set([...previousServices, service])),
            _charge_whatsapp_entries: previousEntries
        };

        setClients(prev => prev.map(c => c.id === client.id ? { ...c, is_contacted: true, game_progress: nextProgress } : c));
        await saveClientToDB({
            id: client.id,
            phone_number: client.phone_number,
            is_contacted: true,
            game_progress: nextProgress
        });
    };

    return (
        <div className={`min-h-screen font-sans transition-colors duration-300 ${darkMode ? 'dark bg-slate-950 text-white' : 'bg-indigo-50/30 text-indigo-950'}`}>
            <div className="bg-white dark:bg-slate-900 px-6 py-5 flex justify-between items-center shadow-sm sticky top-0 z-30 border-b border-indigo-100 dark:border-slate-800">
                <div className="flex items-center gap-3">
                    <div className="bg-indigo-600 p-2.5 rounded-2xl text-white shadow-lg"><ShieldAlert size={24} /></div>
                    <h1 className="font-black text-xl text-indigo-900 dark:text-white">EuDorama Admin</h1>
                    <div className="hidden sm:flex items-center gap-1.5 px-3 py-1 bg-emerald-50 dark:bg-emerald-900/30 text-emerald-600 dark:text-emerald-400 rounded-full border border-emerald-100 dark:border-emerald-800">
                        <Wifi size={12} className="animate-pulse" />
                        <span className="text-[10px] font-black uppercase tracking-widest">Realtime Ativo</span>
                    </div>
                </div>
                <div className="flex items-center gap-2">
                    <button
                        type="button"
                        onClick={openAdminPassModal}
                        className="flex items-center gap-1.5 text-indigo-600 dark:text-indigo-300 bg-indigo-50 dark:bg-slate-800 hover:bg-indigo-100 px-3 py-2.5 rounded-xl font-bold text-xs uppercase transition-all"
                        title="Alterar senha de acesso ao Painel Administrativo"
                    >
                        <Key size={15} />
                        <span className="hidden sm:inline">Senha Admin</span>
                    </button>
                    <button onClick={() => setDarkMode(!darkMode)} className="p-2.5 rounded-xl bg-indigo-50 dark:bg-slate-800 text-indigo-600">
                        {darkMode ? <Sun size={20} /> : <Moon size={20} />}
                    </button>
                    <button onClick={onLogout} className="flex items-center gap-2 text-red-500 bg-red-50 dark:bg-red-900/20 px-4 py-2.5 rounded-xl font-bold text-xs uppercase">
                        Sair
                    </button>
                </div>
            </div>

            <main className="max-w-5xl mx-auto px-4 mt-8 space-y-6">
                <div className="flex bg-white dark:bg-slate-900 p-1 rounded-2xl shadow-sm border border-indigo-100 dark:border-slate-800 overflow-x-auto scrollbar-hide">
                    {[
                        { id: 'clients', icon: Users, label: 'Clientes' },
                        { id: 'finances', icon: BarChart3, label: 'Finanças' },
                        { id: 'buscar_login', icon: Search, label: 'Buscar Login' },
                        { id: 'credentials', icon: Key, label: 'Contas' },
                        { id: 'trash', icon: Trash2, label: 'Lixeira' },
                        { id: 'history', icon: History, label: 'Histórico' },
                        { id: 'charge_whatsapp', icon: MessageCircle, label: 'Cobrança WhatsApp' },
                        { id: 'danger', icon: AlertTriangle, label: 'Segurança' }
                    ].map(tab => (
                        <button key={tab.id} onClick={() => setActiveTab(tab.id as any)} className={`flex-1 min-w-fit py-3 px-5 rounded-xl text-[10px] font-black uppercase transition-all flex flex-col sm:flex-row items-center justify-center gap-1.5 ${activeTab === tab.id ? 'bg-indigo-600 text-white shadow-md' : 'text-indigo-400 hover:bg-indigo-50 dark:hover:bg-slate-800'}`}>
                            <tab.icon size={16} /> <span className="hidden sm:inline">{tab.label}</span>
                        </button>
                    ))}
                </div>

                {activeTab === 'clients' && (
                    <div className="space-y-6 animate-fade-in pb-32">
                        <div className="bg-white dark:bg-slate-900 p-6 rounded-[2rem] shadow-sm border border-indigo-100 dark:border-slate-800 space-y-4">
                            <div className="flex justify-between items-center px-1">
                                <p className="text-xs font-black text-indigo-400 uppercase tracking-widest">Base de Dados</p>
                                <div className="bg-indigo-50 text-indigo-600 px-3 py-1 rounded-lg text-[10px] font-black uppercase">Total: {clients.filter(c => !c.deleted).length} Clientes</div>
                            </div>
                            <div className="flex items-center gap-3 bg-indigo-50 dark:bg-slate-800 px-5 py-4 rounded-2xl border border-indigo-100 dark:border-slate-700">
                                <Search className="text-indigo-400" size={24} />
                                <input className="bg-transparent outline-none text-base font-bold w-full text-indigo-900 dark:text-white" placeholder="Buscar por nome ou WhatsApp..." value={clientSearch} onChange={e => setClientSearch(e.target.value)} />
                            </div>
                            <div className="flex flex-wrap gap-2 items-center">
                                <div className="flex gap-2 overflow-x-auto pb-1 scrollbar-hide flex-1">
                                    {[
                                        { id: 'all', label: 'Todos', color: 'bg-indigo-600 text-white' },
                                        { id: 'expiring', label: 'Vencimento Proximo', color: 'bg-orange-100 text-orange-700' },
                                        { id: 'debtor', label: 'Vencidos', color: 'bg-red-100 text-red-700' },
                                        { id: 'tolerance', label: 'Em tolerância', color: 'bg-indigo-100 text-indigo-700' }
                                    ].map(f => (
                                        <button key={f.id} onClick={() => setClientFilterStatus(f.id as any)} className={`px-5 py-2.5 rounded-xl text-[10px] font-black uppercase border transition-all whitespace-nowrap ${clientFilterStatus === f.id ? f.color : 'bg-white dark:bg-slate-900 text-indigo-300 border-indigo-100 dark:border-slate-800'}`}>{f.label}</button>
                                    ))}
                                </div>

                                <div className="flex gap-2">
                                    <button onClick={handleDownloadBackup} className="p-2.5 rounded-xl border flex items-center gap-2 text-[10px] font-black uppercase transition-all bg-white dark:bg-slate-900 text-indigo-600 border-indigo-100 dark:border-slate-800 hover:bg-indigo-50 dark:hover:bg-slate-800" title="Baixar Backup JSON"><Download size={14} /> <span className="hidden sm:inline">Backup</span></button>
                                    <label className="p-2.5 rounded-xl border flex items-center gap-2 text-[10px] font-black uppercase transition-all bg-white dark:bg-slate-900 text-purple-600 border-indigo-100 dark:border-slate-800 hover:bg-purple-50 dark:hover:bg-purple-900/20 cursor-pointer" title="Importar Backup JSON"><Upload size={14} /> <span className="hidden sm:inline">Importar</span><input type="file" accept=".json" className="hidden" onChange={handleImportBackup} /></label>
                                    <button onClick={() => setClientSortByExpiry(!clientSortByExpiry)} className={`p-2.5 rounded-xl border flex items-center gap-2 text-[10px] font-black uppercase transition-all ${clientSortByExpiry ? 'bg-amber-100 dark:bg-amber-900/30 text-amber-700 dark:text-amber-400 border-amber-200 dark:border-amber-800' : 'bg-white dark:bg-slate-900 text-indigo-400 border-indigo-100 dark:border-slate-800'}`} title="Ordenar por Vencimento Próximo"><ArrowUpDown size={14} /> <span className="hidden sm:inline">Vencimento</span></button>
                                </div>
                            </div>
                            <button onClick={() => { setClientForm({ phone_number: '', client_name: '', subscriptions: [], client_password: '' }); setClientModalOpen(true); }} className="w-full bg-indigo-600 text-white font-black py-4 rounded-2xl flex items-center justify-center gap-2 shadow-lg shadow-indigo-100"><Plus size={24} /> Novo Cliente</button>
                        </div>

                        <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
                            {filteredClients.map((client) => {
                                const chargeTag = getChargeTagMeta(client);
                                return (
                                <div key={client.id} className="bg-white dark:bg-slate-900 rounded-[2.5rem] p-6 shadow-sm border border-indigo-50 dark:border-slate-800 flex flex-col hover:border-indigo-200 dark:hover:border-slate-700 transition-all">
                                    <div className="flex justify-between items-start mb-4">
                                        <div className="min-w-0">
                                            <h3 className={`font-black text-gray-900 dark:text-white text-lg truncate leading-tight ${client.deleted ? 'line-through opacity-50' : ''}`}>{client.client_name || 'Sem Nome'}</h3>
                                            <p className="text-xs font-bold text-indigo-400 mt-1 flex items-center gap-1.5">
                                                <Phone size={12} /> {client.phone_number}
                                                {client.deleted && <span className="bg-red-600 text-white px-2 py-0.5 rounded-md text-[9px] uppercase tracking-widest ml-2">Lixeira</span>}
                                                {chargeTag.hasSent && <span className="bg-emerald-100 text-emerald-700 px-2 py-0.5 rounded-md text-[9px] uppercase tracking-widest ml-2">{chargeTag.label}</span>}
                                                {clientFilterStatus === 'expiring' && getExpiringSortMeta(client).inclusionMs > 0 && (
                                                    <span className="bg-amber-100 text-amber-700 px-2 py-0.5 rounded-md text-[9px] uppercase tracking-widest ml-2">
                                                        Incluido: {new Date(getExpiringSortMeta(client).inclusionMs).toLocaleDateString()}
                                                    </span>
                                                )}
                                                {client.observation && <span title={client.observation} className="text-amber-500 cursor-help"><AlertTriangle size={14} /></span>}
                                            </p>
                                        </div>
                                        <div className="flex gap-2">
                                            {client.deleted ? (
                                                <>
                                                    <button onClick={() => { setClientForm({ ...client, subscriptions: normalizeSubscriptions(client.subscriptions, client.duration_months) }); setClientModalOpen(true); }} className="px-4 py-3 rounded-xl bg-purple-100 text-purple-700 font-black text-xs uppercase hover:bg-purple-200 transition-all flex items-center gap-2" title="Ver Detalhes">
                                                        <Eye size={16} /> Ver
                                                    </button>
                                                    <button onClick={() => handleRestoreClient(client)} className="px-4 py-3 rounded-xl bg-orange-100 text-orange-700 font-black text-xs uppercase hover:bg-orange-200 transition-all flex items-center gap-2">
                                                        <Undo2 size={16} /> Restaurar
                                                    </button>
                                                </>
                                            ) : (
                                                <button onClick={() => { setClientForm({ ...client, subscriptions: normalizeSubscriptions(client.subscriptions, client.duration_months) }); setClientModalOpen(true); }} className="p-3 rounded-xl bg-indigo-50 dark:bg-slate-800 text-indigo-600 dark:text-indigo-400 hover:bg-indigo-600 hover:text-white transition-all"><Edit2 size={18} /></button>
                                            )}
                                            <button onClick={() => handleSoftDeleteClient(client)} className="p-3 rounded-xl bg-red-50 dark:bg-red-900/20 text-red-600 dark:text-red-400 hover:bg-red-600 hover:text-white transition-all"><Trash2 size={18} /></button>
                                        </div>
                                    </div>

                                    <div className="space-y-3 mb-4">
                                        {(normalizeSubscriptions(client.subscriptions || [], client.duration_months) as string[]).map((sub, i) => {
                                            const parts = sub.split('|');
                                            const serviceName = parts[0];
                                            const expiry = calculateExpiry(parts[1], parseInt(parts[3] || '1'));
                                            const daysLeft = getDaysRemaining(expiry);

                                            // Tolerance Check
                                            const toleranceDate = parts[4] ? new Date(parts[4]) : null;
                                            if (toleranceDate) toleranceDate.setHours(23, 59, 59, 999);
                                            const now = new Date();
                                            const isInTolerance = toleranceDate && toleranceDate.getTime() >= now.getTime();
                                            const toleranceDaysLeft = toleranceDate ? Math.ceil((toleranceDate.getTime() - now.getTime()) / (1000 * 60 * 60 * 24)) : 0;

                                            let statusColor = daysLeft < 0
                                                ? (isInTolerance ? "bg-indigo-50 dark:bg-indigo-900/20 text-indigo-600 dark:text-indigo-400 border-indigo-100 dark:border-indigo-900/30" : "bg-red-50 dark:bg-red-900/20 text-red-600 dark:text-red-400 border-red-100 dark:border-red-900/30")
                                                : (daysLeft <= 5 ? "bg-amber-50 dark:bg-amber-900/20 text-amber-600 dark:text-amber-400 border-amber-100 dark:border-amber-900/30" : "bg-green-50 dark:bg-green-900/20 text-green-700 dark:text-green-400 border-green-100 dark:border-green-900/30");

                                            return (
                                                <div key={i} className={`p-4 rounded-2xl border flex flex-col gap-3 transition-all ${statusColor}`}>
                                                    <div className="flex justify-between items-center">
                                                        <div className="flex flex-col">
                                                            <span className="font-black text-xs uppercase tracking-wider">{serviceName}</span>
                                                            <span className="text-[10px] font-bold opacity-80">
                                                                {isInTolerance
                                                                    ? `Em Tolerância (${toleranceDaysLeft}d)`
                                                                    : (daysLeft < 0 ? 'Vencido há ' + Math.abs(daysLeft) + 'd' : `Vence em ${expiry.toLocaleDateString()} (${daysLeft}d)`)}
                                                            </span>
                                                        </div>
                                                        <div className="flex gap-1.5">
                                                            <button onClick={() => { void sendWhatsAppMessage(client.phone_number, client.client_name || 'Dorameira', serviceName, expiry, client, parts[1]); }} className="p-2.5 bg-white/50 dark:bg-slate-800/50 hover:bg-emerald-500 hover:text-white rounded-xl transition-all"><MessageCircle size={16} className="text-emerald-600 dark:text-emerald-400 hover:text-inherit" /></button>
                                                        </div>
                                                    </div>
                                                    <div className="flex gap-2">
                                                        <button onClick={() => handleRenewSmart(client, i)} className="flex-1 py-2.5 bg-white/80 dark:bg-slate-800/80 hover:bg-indigo-600 hover:text-white rounded-xl text-[10px] font-black uppercase flex items-center justify-center gap-2 transition-all shadow-sm border border-white dark:border-slate-700"><RotateCw size={14} /> Renovar</button>
                                                        {daysLeft < 0 && (
                                                            <button onClick={() => {
                                                                const daysStr = prompt("Quantos dias de tolerância?", "3");
                                                                if (daysStr) {
                                                                    const days = parseInt(daysStr);
                                                                    if (!isNaN(days) && days > 0) handleAddTolerance(client, i, days);
                                                                }
                                                            }} className="px-3 py-2.5 bg-amber-100 text-amber-700 hover:bg-amber-200 rounded-xl text-[10px] font-black uppercase transition-all shadow-sm border border-amber-200" title="Adicionar dias de tolerância">
                                                                +Dias
                                                            </button>
                                                        )}
                                                    </div>
                                                </div>
                                            );
                                        })}
                                    </div>
                                </div>
                                );
                            })}
                        </div>
                    </div>
                )}

                {activeTab === 'finances' && (
                    <div className="space-y-8 animate-fade-in pb-32">
                        <div className="bg-white dark:bg-slate-900 p-2 rounded-[2rem] border border-gray-100 dark:border-slate-800 shadow-sm flex flex-wrap gap-2">
                            <button
                                type="button"
                                onClick={() => setFinanceSubTab('system')}
                                className={`flex-1 min-w-[200px] py-3.5 px-5 rounded-2xl text-xs font-black uppercase tracking-wider flex items-center justify-center gap-2 transition-all ${
                                    financeSubTab === 'system'
                                        ? 'bg-indigo-600 text-white shadow-lg shadow-indigo-200 dark:shadow-none'
                                        : 'text-gray-600 dark:text-gray-300 hover:bg-gray-50 dark:hover:bg-slate-800'
                                }`}
                            >
                                <BarChart3 size={16} /> Finanças EuDorama (Sistema)
                            </button>
                            <button
                                type="button"
                                onClick={() => setFinanceSubTab('personal')}
                                className={`flex-1 min-w-[200px] py-3.5 px-5 rounded-2xl text-xs font-black uppercase tracking-wider flex items-center justify-center gap-2 transition-all ${
                                    financeSubTab === 'personal'
                                        ? 'bg-gradient-to-r from-teal-600 to-emerald-600 text-white shadow-lg shadow-teal-200 dark:shadow-none'
                                        : 'text-gray-600 dark:text-gray-300 hover:bg-gray-50 dark:hover:bg-slate-800'
                                }`}
                            >
                                <Wallet size={16} /> Finança Pessoal (Gastos & Externas)
                            </button>
                        </div>

                        {financeSubTab === 'personal' ? (
                            <PersonalFinancePanel
                                eudoramaMonthlyNet={financeStats.totalProfit}
                                eudoramaEstimatedNet={financeStats.estimated.estimatedMonthlyNet}
                                credentials={credentials}
                                adSpendEnabled={adSpendEnabled}
                                adSpendPerDay={adSpendPerDay}
                            />
                        ) : (
                        <div className="space-y-8">
                        <div className="bg-white dark:bg-slate-900 p-8 rounded-[2.5rem] border-4 border-indigo-600/10 dark:border-indigo-500/10 shadow-sm space-y-6">
                            <div className="flex items-center gap-3 mb-2">
                                <div className="p-3 bg-indigo-600 text-white rounded-2xl shadow-lg shadow-indigo-200"><Filter size={24} /></div>
                                <div>
                                    <h3 className="text-xl font-black text-gray-900">Consulta de Vencimentos</h3>
                                    <p className="text-xs font-bold text-indigo-400 uppercase tracking-widest">Recebimentos agrupados por cliente e período</p>
                                </div>
                            </div>

                            {/* BOTOES RAPIDOS DE PERIODO */}
                            <div className="flex flex-wrap gap-2 pt-2 border-t border-gray-100 dark:border-slate-800">
                                <span className="text-[10px] font-black uppercase text-gray-400 self-center mr-1 flex items-center gap-1">
                                    <Zap size={12} className="text-amber-500" /> Filtros Rápidos:
                                </span>
                                <button
                                    type="button"
                                    onClick={() => applyQuickPeriod('today')}
                                    className="px-3 py-1.5 rounded-xl bg-indigo-50 dark:bg-indigo-900/30 hover:bg-indigo-100 text-indigo-700 dark:text-indigo-300 text-xs font-black uppercase transition-all"
                                >
                                    Hoje
                                </button>
                                <button
                                    type="button"
                                    onClick={() => applyQuickPeriod('next7')}
                                    className="px-3 py-1.5 rounded-xl bg-indigo-50 dark:bg-indigo-900/30 hover:bg-indigo-100 text-indigo-700 dark:text-indigo-300 text-xs font-black uppercase transition-all"
                                >
                                    Próximos 7 dias
                                </button>
                                <button
                                    type="button"
                                    onClick={() => applyQuickPeriod('next15')}
                                    className="px-3 py-1.5 rounded-xl bg-indigo-50 dark:bg-indigo-900/30 hover:bg-indigo-100 text-indigo-700 dark:text-indigo-300 text-xs font-black uppercase transition-all"
                                >
                                    Próximos 15 dias
                                </button>
                                <button
                                    type="button"
                                    onClick={() => applyQuickPeriod('next30')}
                                    className="px-3 py-1.5 rounded-xl bg-indigo-50 dark:bg-indigo-900/30 hover:bg-indigo-100 text-indigo-700 dark:text-indigo-300 text-xs font-black uppercase transition-all"
                                >
                                    Próximos 30 dias
                                </button>
                                <button
                                    type="button"
                                    onClick={() => applyQuickPeriod('thisMonth')}
                                    className="px-3 py-1.5 rounded-xl bg-indigo-50 dark:bg-indigo-900/30 hover:bg-indigo-100 text-indigo-700 dark:text-indigo-300 text-xs font-black uppercase transition-all"
                                >
                                    Este Mês
                                </button>
                                <button
                                    type="button"
                                    onClick={() => applyQuickPeriod('nextMonth')}
                                    className="px-3 py-1.5 rounded-xl bg-indigo-50 dark:bg-indigo-900/30 hover:bg-indigo-100 text-indigo-700 dark:text-indigo-300 text-xs font-black uppercase transition-all"
                                >
                                    Próximo Mês
                                </button>
                            </div>

                            <div className="grid grid-cols-1 sm:grid-cols-3 gap-4 items-end">
                                <div className="space-y-1">
                                    <label className="text-[10px] font-black uppercase text-gray-400 ml-1">Data de Início</label>
                                    <input
                                        type="date"
                                        className="w-full bg-gray-50 dark:bg-slate-800 p-4 rounded-2xl border-2 border-transparent focus:border-indigo-600 outline-none font-bold text-gray-800 dark:text-white"
                                        value={dateStart}
                                        onChange={e => {
                                            const v = e.target.value;
                                            setDateStart(v);
                                            if (v && dateEnd) handleConsultVencimentos(v, dateEnd);
                                        }}
                                    />
                                </div>
                                <div className="space-y-1">
                                    <label className="text-[10px] font-black uppercase text-gray-400 ml-1">Data de Fim</label>
                                    <input
                                        type="date"
                                        className="w-full bg-gray-50 dark:bg-slate-800 p-4 rounded-2xl border-2 border-transparent focus:border-indigo-600 outline-none font-bold text-gray-800 dark:text-white"
                                        value={dateEnd}
                                        onChange={e => {
                                            const v = e.target.value;
                                            setDateEnd(v);
                                            if (dateStart && v) handleConsultVencimentos(dateStart, v);
                                        }}
                                    />
                                </div>
                                <button
                                    onClick={() => handleConsultVencimentos()}
                                    className="bg-indigo-600 text-white font-black py-4 rounded-2xl shadow-lg hover:bg-indigo-700 transition-all flex items-center justify-center gap-2 active:scale-95"
                                >
                                    <Filter size={18} /> Consultar Vencimentos
                                </button>
                            </div>

                            {hasConsulted && (
                                <div className="mt-8 space-y-8 animate-slide-up">
                                    {/* CARD PRINCIPAL DO PERÍODO */}
                                    <div className="bg-indigo-600 p-6 rounded-[2rem] text-white shadow-xl space-y-4">
                                        <div className="grid grid-cols-2 md:grid-cols-5 gap-4 pb-4 border-b border-indigo-500">
                                            <div>
                                                <p className="text-[10px] font-black uppercase text-indigo-200">Receitas Clientes (Bruto)</p>
                                                <h4 className="text-2xl lg:text-3xl font-black">R$ {formatCurrency(totalPeriod)}</h4>
                                                <p className="text-[10px] text-indigo-200">{flatVencimentos.length} contas ({groupedVencimentos.length} clientes)</p>
                                            </div>
                                            <div>
                                                <p className="text-[10px] font-black uppercase text-indigo-200">Custos Contas Apps</p>
                                                <h4 className="text-2xl lg:text-3xl font-black text-red-200">- R$ {formatCurrency(periodCosts.accounts)}</h4>
                                                <p className="text-[10px] text-indigo-200">{periodAccounts.length} contas vencendo</p>
                                            </div>
                                            <div>
                                                <p className="text-[10px] font-black uppercase text-indigo-200">Anúncios ({periodCosts.days}d)</p>
                                                <h4 className="text-2xl lg:text-3xl font-black text-amber-200">- R$ {formatCurrency(periodCosts.adSpend)}</h4>
                                                <p className="text-[10px] text-indigo-200">{adSpendEnabled ? 'Marketing ativo' : 'Desativado'}</p>
                                            </div>
                                            <div className="bg-white/15 p-3 rounded-2xl flex flex-col justify-center">
                                                <p className="text-[10px] font-black uppercase text-emerald-200">Lucro Líquido</p>
                                                <h4 className="text-2xl lg:text-3xl font-black text-emerald-300">
                                                    R$ {formatCurrency(totalPeriod - periodCosts.accounts - periodCosts.adSpend)}
                                                </h4>
                                            </div>
                                            <div className="col-span-2 md:col-span-1 bg-cyan-400/20 border border-cyan-300/30 p-3 rounded-2xl flex flex-col justify-center">
                                                <p className="text-[10px] font-black uppercase text-cyan-100">Valor Estimado</p>
                                                <h4 className="text-xl lg:text-2xl font-black text-white">
                                                    R$ {formatCurrency(periodEstimated.gross)}
                                                </h4>
                                                <p className="text-[10px] font-bold text-cyan-200">
                                                    Líq. Est.: R$ {formatCurrency(periodEstimated.net)} · {periodEstimated.count} contas
                                                </p>
                                            </div>
                                        </div>

                                        {/* ORION 100% - PERÍODO */}
                                        <div className="pt-2">
                                            <div className="bg-white/10 rounded-2xl p-4 space-y-2">
                                                <div className="flex items-center justify-between">
                                                    <div className="flex items-center gap-2">
                                                        <div className="w-8 h-8 bg-blue-500 rounded-xl flex items-center justify-center text-white font-black text-sm">O</div>
                                                        <span className="font-black text-sm">Orion</span>
                                                    </div>
                                                    <span className="text-[9px] font-bold uppercase text-indigo-200">100% das receitas e 100% dos gastos</span>
                                                </div>
                                                <div className="grid grid-cols-2 sm:grid-cols-4 gap-2 text-center">
                                                    <div>
                                                        <p className="text-[8px] font-bold text-indigo-200 uppercase">Bruto</p>
                                                        <p className="font-bold text-sm">R$ {formatCurrency(orionPeriod)}</p>
                                                    </div>
                                                    <div>
                                                        <p className="text-[8px] font-bold text-indigo-200 uppercase">Custos</p>
                                                        <p className="font-bold text-sm text-red-300">- R$ {formatCurrency(periodCosts.orionAccounts + periodCosts.orionAdSpend)}</p>
                                                    </div>
                                                    <div className="bg-white/10 rounded-xl py-1">
                                                        <p className="text-[8px] font-bold text-emerald-200 uppercase">Líquido</p>
                                                        <p className="font-black text-sm text-emerald-300">R$ {formatCurrency(orionPeriod - periodCosts.orionAccounts - periodCosts.orionAdSpend)}</p>
                                                    </div>
                                                    <div className="bg-cyan-400/20 rounded-xl py-1">
                                                        <p className="text-[8px] font-bold text-cyan-100 uppercase">Valor Estimado (Líq.)</p>
                                                        <p className="font-black text-sm text-cyan-200">R$ {formatCurrency(periodEstimated.net)}</p>
                                                    </div>
                                                </div>
                                            </div>
                                        </div>
                                    </div>

                                    {/* SELETOR DE VISUALIZAÇÃO: TODAS AS CONTAS / POR CLIENTE / CONTAS DE APPS */}
                                    <div className="flex flex-col sm:flex-row sm:items-center sm:justify-between gap-4 pt-2">
                                        <div className="flex bg-gray-100 dark:bg-slate-800 p-1.5 rounded-2xl gap-1">
                                            <button
                                                type="button"
                                                onClick={() => setVencimentosViewMode('flat')}
                                                className={`px-4 py-2 rounded-xl text-xs font-black uppercase transition-all ${
                                                    vencimentosViewMode === 'flat'
                                                        ? 'bg-indigo-600 text-white shadow-md'
                                                        : 'text-gray-600 dark:text-gray-300 hover:text-indigo-600'
                                                }`}
                                            >
                                                Todas as Contas ({flatVencimentos.length})
                                            </button>
                                            <button
                                                type="button"
                                                onClick={() => setVencimentosViewMode('grouped')}
                                                className={`px-4 py-2 rounded-xl text-xs font-black uppercase transition-all ${
                                                    vencimentosViewMode === 'grouped'
                                                        ? 'bg-indigo-600 text-white shadow-md'
                                                        : 'text-gray-600 dark:text-gray-300 hover:text-indigo-600'
                                                }`}
                                            >
                                                Por Cliente ({groupedVencimentos.length})
                                            </button>
                                            <button
                                                type="button"
                                                onClick={() => setVencimentosViewMode('apps')}
                                                className={`px-4 py-2 rounded-xl text-xs font-black uppercase transition-all ${
                                                    vencimentosViewMode === 'apps'
                                                        ? 'bg-indigo-600 text-white shadow-md'
                                                        : 'text-gray-600 dark:text-gray-300 hover:text-indigo-600'
                                                }`}
                                            >
                                                Contas de Apps ({periodAccounts.length})
                                            </button>
                                        </div>

                                        {isVencimentosListExpanded && vencimentosViewMode !== 'apps' && (
                                            <div className="flex flex-wrap items-center gap-2">
                                                <div className="relative flex-1 sm:w-64">
                                                    <Search size={14} className="absolute left-3 top-1/2 -translate-y-1/2 text-gray-400" />
                                                    <input
                                                        type="text"
                                                        placeholder="Buscar cliente, tel ou app..."
                                                        className="w-full bg-gray-50 dark:bg-slate-800 pl-9 pr-3 py-2 rounded-xl border border-gray-200 dark:border-slate-700 text-xs font-bold outline-none focus:border-indigo-600"
                                                        value={vencimentosSearchTerm}
                                                        onChange={e => setVencimentosSearchTerm(e.target.value)}
                                                    />
                                                </div>
                                                <select
                                                    value={vencimentosServiceFilter}
                                                    onChange={e => setVencimentosServiceFilter(e.target.value)}
                                                    className="bg-gray-50 dark:bg-slate-800 px-3 py-2 rounded-xl border border-gray-200 dark:border-slate-700 text-xs font-bold outline-none text-gray-700 dark:text-gray-200"
                                                >
                                                    <option value="ALL">Todos os Apps</option>
                                                    {SERVICES.map(s => (
                                                        <option key={s} value={s}>{s}</option>
                                                    ))}
                                                </select>
                                                <select
                                                    value={vencimentosStatusFilter}
                                                    onChange={e => setVencimentosStatusFilter(e.target.value)}
                                                    className="bg-gray-50 dark:bg-slate-800 px-3 py-2 rounded-xl border border-gray-200 dark:border-slate-700 text-xs font-bold outline-none text-gray-700 dark:text-gray-200"
                                                >
                                                    <option value="ALL">Todos os Prazos</option>
                                                    <option value="today">Vencem Hoje</option>
                                                    <option value="next7">Próximos 7 dias</option>
                                                    <option value="expired">Já Vencidas</option>
                                                </select>
                                            </div>
                                        )}
                                    </div>

                                    {/* 1. VISÃO TODAS AS CONTAS QUE VENCEM NO PERÍODO */}
                                    {vencimentosViewMode === 'flat' && (
                                        <div className="bg-white dark:bg-slate-900 rounded-[2rem] border border-gray-100 dark:border-slate-800 shadow-sm overflow-hidden space-y-4 p-6">
                                            <div
                                                onClick={() => setIsVencimentosListExpanded(prev => !prev)}
                                                className={`flex flex-wrap justify-between items-center gap-3 cursor-pointer select-none ${isVencimentosListExpanded ? 'pb-2 border-b border-gray-100 dark:border-slate-800' : ''}`}
                                            >
                                                <div>
                                                    <h4 className="font-black text-base text-gray-900 dark:text-white flex items-center gap-2">
                                                        <Clock size={18} className="text-indigo-600" />
                                                        Todas as Contas que Vencem no Período ({filteredFlatVencimentos.length})
                                                    </h4>
                                                    <p className="text-[11px] font-medium text-gray-400">
                                                        Exibindo cada conta e assinatura individualmente em ordem cronológica de vencimento
                                                    </p>
                                                </div>
                                                <div className="flex items-center gap-2">
                                                    <span className="text-xs font-black text-indigo-600 bg-indigo-50 dark:bg-indigo-900/30 px-3 py-1.5 rounded-xl">
                                                        Total: R$ {formatCurrency(filteredFlatVencimentos.reduce((sum, item) => sum + item.price, 0))}
                                                    </span>
                                                    <button
                                                        type="button"
                                                        onClick={(e) => {
                                                            e.stopPropagation();
                                                            setIsVencimentosListExpanded(prev => !prev);
                                                        }}
                                                        className="px-3 py-1.5 rounded-xl text-[10px] font-black uppercase bg-gray-100 hover:bg-gray-200 dark:bg-slate-800 dark:hover:bg-slate-700 text-gray-700 dark:text-gray-200 flex items-center gap-1 transition-all"
                                                    >
                                                        {isVencimentosListExpanded ? 'Minimizar' : 'Expandir'}
                                                        {isVencimentosListExpanded ? <ChevronUp size={14} /> : <ChevronDown size={14} />}
                                                    </button>
                                                </div>
                                            </div>

                                            {isVencimentosListExpanded && (filteredFlatVencimentos.length === 0 ? (
                                                <div className="py-12 text-center text-xs font-bold text-gray-400 bg-gray-50 dark:bg-slate-800/50 rounded-2xl border border-dashed border-gray-200 dark:border-slate-700">
                                                    Nenhuma conta de cliente vence dentro do período selecionado.
                                                </div>
                                            ) : (
                                                <div className="overflow-x-auto">
                                                    <table className="w-full text-left">
                                                        <thead>
                                                            <tr className="text-[10px] font-black uppercase text-gray-400 border-b border-gray-100 dark:border-slate-800">
                                                                <th className="px-3 py-3">Vencimento</th>
                                                                <th className="px-3 py-3">Aplicativo</th>
                                                                <th className="px-3 py-3">Cliente / Contato</th>
                                                                <th className="px-3 py-3 text-right">Valor</th>
                                                                <th className="px-3 py-3 text-right">Ação</th>
                                                            </tr>
                                                        </thead>
                                                        <tbody className="divide-y divide-gray-100 dark:divide-slate-800">
                                                            {filteredFlatVencimentos.map(acc => {
                                                                const isExpired = acc.daysRemaining < 0;
                                                                const isToday = acc.daysRemaining === 0;

                                                                return (
                                                                    <tr key={acc.id} className="hover:bg-gray-50/80 dark:hover:bg-slate-800/40 transition-colors">
                                                                        {/* DATA & STATUS */}
                                                                        <td className="px-3 py-3 whitespace-nowrap">
                                                                            <div className="flex flex-col">
                                                                                <span className="font-black text-xs text-gray-900 dark:text-white">
                                                                                    {acc.expiry.toLocaleDateString()}
                                                                                </span>
                                                                                <span className="mt-0.5">
                                                                                    {isExpired ? (
                                                                                        <span className="px-2 py-0.5 rounded-lg bg-red-100 text-red-700 font-black text-[9px] uppercase">
                                                                                            Vencida há {Math.abs(acc.daysRemaining)}d
                                                                                        </span>
                                                                                    ) : isToday ? (
                                                                                        <span className="px-2 py-0.5 rounded-lg bg-amber-100 text-amber-800 font-black text-[9px] uppercase">
                                                                                            Vence Hoje
                                                                                        </span>
                                                                                    ) : (
                                                                                        <span className={`px-2 py-0.5 rounded-lg font-black text-[9px] uppercase ${
                                                                                            acc.daysRemaining <= 3 ? 'bg-amber-100 text-amber-800' : 'bg-emerald-100 text-emerald-800'
                                                                                        }`}>
                                                                                            Em {acc.daysRemaining} dias
                                                                                        </span>
                                                                                    )}
                                                                                </span>
                                                                            </div>
                                                                        </td>

                                                                        {/* APLICATIVO */}
                                                                        <td className="px-3 py-3 whitespace-nowrap">
                                                                            <div className="flex items-center gap-2">
                                                                                <span className={`px-2.5 py-1 rounded-xl font-black text-xs border ${getServiceBadgeClass(acc.service)}`}>
                                                                                    {acc.service}
                                                                                </span>
                                                                                <span className="text-[10px] font-bold text-gray-400">
                                                                                    {acc.duration === 1 ? '1 Mês' : `${acc.duration} Meses`}
                                                                                </span>
                                                                            </div>
                                                                        </td>

                                                                        {/* CLIENTE & TELEFONE */}
                                                                        <td className="px-3 py-3">
                                                                            <div className="flex flex-col">
                                                                                <span className="font-black text-sm text-gray-900 dark:text-white">
                                                                                    {acc.clientName}
                                                                                </span>
                                                                                <span className="text-[11px] font-medium text-gray-500 dark:text-gray-400">
                                                                                    {acc.phoneNumber}
                                                                                </span>
                                                                                {acc.assignedCredentialEmail && (
                                                                                    <span className="text-[10px] font-mono text-indigo-500 mt-0.5 flex items-center gap-1">
                                                                                        <Key size={10} /> {acc.assignedCredentialEmail}
                                                                                    </span>
                                                                                )}
                                                                            </div>
                                                                        </td>

                                                                        {/* VALOR */}
                                                                        <td className="px-3 py-3 text-right whitespace-nowrap">
                                                                            <span className="font-black text-sm text-indigo-600 dark:text-indigo-400">
                                                                                R$ {formatCurrency(acc.price)}
                                                                            </span>
                                                                        </td>

                                                                        {/* AÇÕES */}
                                                                        <td className="px-3 py-3 text-right whitespace-nowrap">
                                                                            <div className="flex items-center justify-end gap-1.5">
                                                                                <button
                                                                                    type="button"
                                                                                    onClick={() => sendWhatsAppMessage(acc.phoneNumber, acc.clientName, acc.service, acc.expiry, acc.clientRef, acc.startDate)}
                                                                                    className="p-2 bg-emerald-50 text-emerald-700 hover:bg-emerald-600 hover:text-white rounded-xl transition-all shadow-sm flex items-center gap-1 text-[11px] font-bold"
                                                                                    title="Cobrar / Lembrar via WhatsApp"
                                                                                >
                                                                                    <MessageCircle size={14} />
                                                                                    <span className="hidden sm:inline">WhatsApp</span>
                                                                                </button>
                                                                                <button
                                                                                    type="button"
                                                                                    onClick={() => copyToClipboard(`${acc.clientName} - ${acc.service} - Vence: ${acc.expiry.toLocaleDateString()} - R$ ${formatCurrency(acc.price)}`, acc.id)}
                                                                                    className="p-2 bg-gray-100 hover:bg-gray-200 text-gray-700 dark:bg-slate-800 dark:text-gray-300 rounded-xl transition-all"
                                                                                    title="Copiar dados da conta"
                                                                                >
                                                                                    {copiedId === acc.id ? <Check size={14} className="text-emerald-500" /> : <Copy size={14} />}
                                                                                </button>
                                                                            </div>
                                                                        </td>
                                                                    </tr>
                                                                );
                                                            })}
                                                        </tbody>
                                                    </table>
                                                </div>
                                            ))}
                                        </div>
                                    )}

                                    {/* 2. VISÃO AGRUPADA POR CLIENTE */}
                                    {vencimentosViewMode === 'grouped' && (
                                        <div className="space-y-4">
                                            <div
                                                onClick={() => setIsVencimentosListExpanded(prev => !prev)}
                                                className="bg-white dark:bg-slate-900 rounded-[2rem] border border-gray-100 dark:border-slate-800 shadow-sm px-6 py-4 flex flex-wrap justify-between items-center gap-3 cursor-pointer select-none"
                                            >
                                                <h4 className="font-black text-base text-gray-900 dark:text-white flex items-center gap-2">
                                                    <Users size={18} className="text-indigo-600" />
                                                    Clientes com Contas a Vencer no Período ({groupedVencimentos.length})
                                                </h4>
                                                <div className="flex items-center gap-2">
                                                    <span className="text-xs font-black text-indigo-600 bg-indigo-50 dark:bg-indigo-900/30 px-3 py-1 rounded-xl">
                                                        Total Receitas: R$ {formatCurrency(totalPeriod)}
                                                    </span>
                                                    <button
                                                        type="button"
                                                        onClick={(e) => {
                                                            e.stopPropagation();
                                                            setIsVencimentosListExpanded(prev => !prev);
                                                        }}
                                                        className="px-3 py-1.5 rounded-xl text-[10px] font-black uppercase bg-gray-100 hover:bg-gray-200 dark:bg-slate-800 dark:hover:bg-slate-700 text-gray-700 dark:text-gray-200 flex items-center gap-1 transition-all"
                                                    >
                                                        {isVencimentosListExpanded ? 'Minimizar' : 'Expandir'}
                                                        {isVencimentosListExpanded ? <ChevronUp size={14} /> : <ChevronDown size={14} />}
                                                    </button>
                                                </div>
                                            </div>

                                            {isVencimentosListExpanded && (
                                                <>
                                                    {(groupedVencimentos || [])
                                                        .filter(clientData => {
                                                            if (!clientData) return false;
                                                            if (!vencimentosSearchTerm || !vencimentosSearchTerm.trim()) return true;
                                                            const term = vencimentosSearchTerm.toLowerCase().trim();
                                                            const nameMatch = String(clientData.name || '').toLowerCase().includes(term);
                                                            const phoneMatch = String(clientData.phone || '').includes(term);
                                                            return nameMatch || phoneMatch;
                                                        })
                                                        .map((clientData, idx) => (
                                                        <div key={idx} className="bg-gray-50 dark:bg-slate-800/50 rounded-[2rem] overflow-hidden border border-gray-100 dark:border-slate-800 shadow-sm">
                                                            <div className="bg-white dark:bg-slate-900 px-6 py-4 flex justify-between items-center border-b border-gray-100 dark:border-slate-800">
                                                                <div>
                                                                    <h4 className="font-black text-gray-900 dark:text-white flex items-center gap-2">
                                                                        <ChevronRight size={18} className="text-indigo-600" />
                                                                        {clientData.name}
                                                                    </h4>
                                                                    <p className="text-[10px] font-bold text-gray-400 ml-6">{clientData.phone}</p>
                                                                </div>
                                                                <div className="text-right">
                                                                    <span className="text-[10px] font-black text-indigo-400 uppercase block">Total Cliente</span>
                                                                    <span className="font-black text-indigo-600">R$ {formatCurrency(clientData.totalUser)}</span>
                                                                </div>
                                                            </div>

                                                            <div className="p-4 overflow-x-auto">
                                                                <table className="w-full text-left">
                                                                    <thead>
                                                                        <tr className="text-[9px] font-black uppercase text-gray-400 tracking-[0.1em]">
                                                                            <th className="px-4 py-2">Aplicativo</th>
                                                                            <th className="px-4 py-2">Vencimento</th>
                                                                            <th className="px-4 py-2 text-right">Preço</th>
                                                                            <th className="px-4 py-2 text-right">Ação</th>
                                                                        </tr>
                                                                    </thead>
                                                                    <tbody className="divide-y divide-gray-100 dark:divide-slate-800">
                                                                        {clientData.vencimentos.map((v: any, vIdx: number) => (
                                                                            <tr key={vIdx} className="text-sm">
                                                                                <td className="px-4 py-3 font-bold text-gray-700 dark:text-gray-300">
                                                                                    <div className="flex items-center gap-2">
                                                                                        <div className={`w-2 h-2 rounded-full ${v.isMonthly ? 'bg-green-500' : 'bg-gray-300'}`}></div>
                                                                                        {v.service}
                                                                                        {!v.isMonthly && <span className="text-[8px] bg-gray-200 text-gray-600 px-1 rounded">NÃO MENSAL</span>}
                                                                                    </div>
                                                                                </td>
                                                                                <td className="px-4 py-3 text-gray-500 font-medium">
                                                                                    {v.expiry.toLocaleDateString()}
                                                                                    <span className="text-xs text-gray-400 ml-2 font-bold">
                                                                                        ({v.daysRemaining < 0 ? `Venceu há ${Math.abs(v.daysRemaining)}d` : v.daysRemaining === 0 ? 'Vence Hoje' : `Em ${v.daysRemaining}d`})
                                                                                    </span>
                                                                                </td>
                                                                                <td className={`px-4 py-3 text-right font-black ${v.isMonthly ? 'text-indigo-600' : 'text-gray-400'}`}>
                                                                                    R$ {formatCurrency(v.price)}
                                                                                </td>
                                                                                <td className="px-4 py-3 text-right">
                                                                                    <button
                                                                                        type="button"
                                                                                        onClick={() => sendWhatsAppMessage(clientData.phone, clientData.name, v.service, v.expiry, clientData.clientRef, v.startDate)}
                                                                                        className="p-1.5 bg-emerald-50 text-emerald-700 hover:bg-emerald-600 hover:text-white rounded-lg transition-all"
                                                                                        title="Avisar cliente via WhatsApp"
                                                                                    >
                                                                                        <MessageCircle size={14} />
                                                                                    </button>
                                                                                </td>
                                                                            </tr>
                                                                        ))}
                                                                    </tbody>
                                                                </table>
                                                            </div>
                                                        </div>
                                                    ))}

                                                    {groupedVencimentos.length === 0 && (
                                                        <div className="text-center py-10 bg-gray-50 dark:bg-slate-800/40 rounded-3xl border-2 border-dashed border-gray-200 dark:border-slate-700">
                                                            <p className="text-gray-400 font-bold uppercase tracking-widest text-sm">Nenhum vencimento de cliente neste período.</p>
                                                        </div>
                                                    )}
                                                </>
                                            )}
                                        </div>
                                    )}

                                    {/* 3. VISÃO CONTAS DOS APPS QUE VENCEM NO PERÍODO (CUSTOS A PAGAR) */}
                                    {vencimentosViewMode === 'apps' && (
                                        <div className="bg-white dark:bg-slate-900 p-6 rounded-[2rem] border border-red-100 dark:border-red-900/30 shadow-sm space-y-4">
                                            <div
                                                onClick={() => setIsVencimentosListExpanded(prev => !prev)}
                                                className="flex flex-wrap justify-between items-center gap-3 cursor-pointer select-none"
                                            >
                                                <div className="flex items-center gap-2">
                                                    <AlertTriangle size={20} className="text-red-500" />
                                                    <h4 className="font-black text-base text-gray-900 dark:text-white">
                                                        Contas dos Apps que Vencem no Período ({periodAccounts.length})
                                                    </h4>
                                                </div>
                                                <div className="flex items-center gap-2">
                                                    <span className="text-xs font-black text-red-600 bg-red-50 dark:bg-red-900/30 px-3 py-1 rounded-xl">
                                                        Total Custos: R$ {formatCurrency(periodCosts.accounts)}
                                                    </span>
                                                    <button
                                                        type="button"
                                                        onClick={(e) => {
                                                            e.stopPropagation();
                                                            setIsVencimentosListExpanded(prev => !prev);
                                                        }}
                                                        className="px-3 py-1.5 rounded-xl text-[10px] font-black uppercase bg-gray-100 hover:bg-gray-200 dark:bg-slate-800 dark:hover:bg-slate-700 text-gray-700 dark:text-gray-200 flex items-center gap-1 transition-all"
                                                    >
                                                        {isVencimentosListExpanded ? 'Minimizar' : 'Expandir'}
                                                        {isVencimentosListExpanded ? <ChevronUp size={14} /> : <ChevronDown size={14} />}
                                                    </button>
                                                </div>
                                            </div>

                                            {isVencimentosListExpanded && (periodAccounts.length === 0 ? (
                                                <div className="py-6 text-center text-xs font-bold text-gray-400 bg-gray-50 dark:bg-slate-800/50 rounded-2xl border border-dashed border-gray-200 dark:border-slate-700">
                                                    ✅ Nenhuma conta de app (credencial) vence no período selecionado.
                                                </div>
                                            ) : (
                                                <div className="overflow-x-auto">
                                                    <table className="w-full text-left">
                                                        <thead>
                                                            <tr className="text-[10px] font-black uppercase text-gray-400 border-b border-gray-100 dark:border-slate-800">
                                                                <th className="px-3 py-2">App</th>
                                                                <th className="px-3 py-2">Conta / E-mail</th>
                                                                <th className="px-3 py-2">Vencimento</th>
                                                                <th className="px-3 py-2">Status</th>
                                                                <th className="px-3 py-2 text-right">Custo Total</th>
                                                                <th className="px-3 py-2 text-right">Orion</th>
                                                            </tr>
                                                        </thead>
                                                        <tbody className="divide-y divide-gray-100 dark:divide-slate-800">
                                                            {periodAccounts.map((acc, aIdx) => (
                                                                <tr key={acc.id || aIdx} className="text-sm">
                                                                    <td className="px-3 py-3 font-bold text-gray-800 dark:text-gray-200">
                                                                        <span className="px-2.5 py-1 rounded-lg bg-indigo-50 dark:bg-indigo-900/40 text-indigo-700 dark:text-indigo-300 font-black text-xs">
                                                                            {acc.service}
                                                                        </span>
                                                                    </td>
                                                                    <td className="px-3 py-3 font-medium text-gray-700 dark:text-gray-300 font-mono text-xs">
                                                                        {acc.email}
                                                                    </td>
                                                                    <td className="px-3 py-3 font-bold text-gray-700 dark:text-gray-300 text-xs">
                                                                        {acc.expiryDate.toLocaleDateString()}
                                                                    </td>
                                                                    <td className="px-3 py-3 text-xs">
                                                                        {acc.daysRemaining < 0 ? (
                                                                            <span className="px-2 py-0.5 rounded-lg bg-red-100 text-red-700 font-black text-[10px] uppercase">
                                                                                Vencida há {Math.abs(acc.daysRemaining)}d
                                                                            </span>
                                                                        ) : acc.daysRemaining === 0 ? (
                                                                            <span className="px-2 py-0.5 rounded-lg bg-amber-100 text-amber-800 font-black text-[10px] uppercase">
                                                                                Vence Hoje
                                                                            </span>
                                                                        ) : (
                                                                            <span className="px-2 py-0.5 rounded-lg bg-emerald-100 text-emerald-800 font-black text-[10px] uppercase">
                                                                                Em {acc.daysRemaining}d
                                                                            </span>
                                                                        )}
                                                                    </td>
                                                                    <td className="px-3 py-3 text-right font-black text-red-600">
                                                                        R$ {formatCurrency(acc.cost)}
                                                                    </td>
                                                                    <td className="px-3 py-3 text-right font-bold text-blue-600 text-xs">
                                                                        R$ {formatCurrency(acc.orionCost)}
                                                                    </td>
                                                                </tr>
                                                            ))}
                                                        </tbody>
                                                    </table>
                                                </div>
                                            ))}
                                        </div>
                                    )}
                                </div>
                            )}
                        </div>

                        <div className="space-y-4">
                            <div className="flex flex-col gap-1 px-4">
                                <h3 className="text-xl font-black text-gray-900 dark:text-white">Resumo Geral Mensal</h3>
                                <p className="text-xs font-bold text-indigo-400 uppercase tracking-widest">Baseado em assinaturas recorrentes de 1 mês (Bruto, Líquido e Valor Estimado)</p>
                            </div>
                            <div className="grid grid-cols-1 md:grid-cols-2 xl:grid-cols-4 gap-4">
                                <div className="bg-gradient-to-br from-indigo-600 to-purple-700 p-7 rounded-[2.5rem] shadow-xl relative overflow-hidden group">
                                    <div className="absolute -right-4 -top-4 opacity-10 group-hover:rotate-12 transition-transform"><Banknote size={110} className="text-white" /></div>
                                    <p className="text-[10px] font-black text-white/60 uppercase tracking-widest">Faturamento Mensal (Bruto)</p>
                                    <h4 className="text-3xl font-black text-white mt-1">R$ {formatCurrency(financeStats.grossRevenue)}</h4>
                                    <div className="mt-4 flex items-center gap-1.5 text-xs font-bold text-indigo-100">
                                        <CheckCircle2 size={14} /> <span>{financeStats.totalClients} assinaturas de 1 mês ativas</span>
                                    </div>
                                </div>

                                <div className={`p-7 rounded-[2.5rem] shadow-xl relative overflow-hidden group ${financeStats.totalProfit >= 0 ? 'bg-gradient-to-br from-emerald-600 to-teal-700' : 'bg-gradient-to-br from-red-600 to-rose-700'}`}>
                                    <div className="absolute -right-4 -top-4 opacity-10 group-hover:rotate-12 transition-transform"><Wallet size={110} className="text-white" /></div>
                                    <p className="text-[10px] font-black text-white/70 uppercase tracking-widest">Lucro Líquido Mensal</p>
                                    <h4 className="text-3xl font-black text-white mt-1">R$ {formatCurrency(financeStats.totalProfit)}</h4>
                                    <div className="mt-4 flex items-center gap-1.5 text-xs font-bold text-emerald-100">
                                        <TrendingUp size={14} /> <span>Bruto - Contas - Anúncios</span>
                                    </div>
                                </div>

                                <div className="bg-gradient-to-br from-cyan-600 to-sky-700 p-7 rounded-[2.5rem] shadow-xl relative overflow-hidden group">
                                    <div className="absolute -right-4 -top-4 opacity-10 group-hover:rotate-12 transition-transform"><Sparkles size={110} className="text-white" /></div>
                                    <p className="text-[10px] font-black text-cyan-100 uppercase tracking-widest">Valor Estimado Mensal</p>
                                    <h4 className="text-3xl font-black text-white mt-1">R$ {formatCurrency(financeStats.estimated.estimatedMonthlyGross)}</h4>
                                    <p className="text-xs font-black text-cyan-100 mt-1">
                                        Líquido Estimado: R$ {formatCurrency(financeStats.estimated.estimatedMonthlyNet)}
                                    </p>
                                    <div className="mt-3 pt-3 border-t border-white/15 space-y-1 text-[10px] font-bold text-cyan-50">
                                        <p>1. Renovações: {financeStats.estimated.factors.renewedSubsCount} já renovaram (média {financeStats.estimated.factors.avgRenewals.toFixed(1)}x)</p>
                                        <p>2. Pós-venc.: {financeStats.estimated.factors.latePayersCount} atrasam (média {financeStats.estimated.factors.avgLateDays.toFixed(1)}d) · {financeStats.estimated.factors.recoverableOverdueCount} recuperáveis</p>
                                        <p>3. Adiantados: {financeStats.estimated.factors.earlyPayersCount} pagam antes (média {financeStats.estimated.factors.avgEarlyDays.toFixed(1)}d)</p>
                                    </div>
                                </div>

                                <div className="bg-white dark:bg-slate-900 p-7 rounded-[2.5rem] border border-orange-100 dark:border-slate-800 shadow-sm relative overflow-hidden group">
                                    <div className="absolute -right-4 -top-4 opacity-5 group-hover:rotate-12 transition-transform"><Clock size={110} className="text-orange-500" /></div>
                                    <p className="text-[10px] font-black text-orange-400 uppercase tracking-widest">Saldo Mensal Pendente</p>
                                    <h4 className="text-3xl font-black text-orange-600 mt-1">R$ {formatCurrency(financeStats.pendingRevenue)}</h4>
                                    <div className="mt-4 flex items-center gap-1.5 text-xs font-bold text-orange-400">
                                        <AlertTriangle size={14} /> <span>Assinaturas mensais vencidas</span>
                                    </div>
                                </div>
                            </div>
                        </div>

                        <div className="bg-white dark:bg-slate-900 p-8 rounded-[2.5rem] border border-indigo-100 dark:border-slate-800 shadow-sm space-y-6">
                            <div className="flex flex-col gap-1">
                                <h3 className="text-xl font-black text-gray-900 dark:text-white">Detalhamento Mensal por App</h3>
                                <p className="text-xs font-bold text-indigo-400 uppercase tracking-widest">Métricas de assinaturas de 1 mês por serviço</p>
                            </div>
                            <div className="overflow-x-auto">
                                <table className="w-full text-left border-separate border-spacing-y-2">
                                    <thead>
                                        <tr className="text-[10px] font-black uppercase text-indigo-300 tracking-widest">
                                            <th className="px-4 py-2">Serviço</th>
                                            <th className="px-4 py-2">Assinantes Mensais</th>
                                            <th className="px-4 py-2 text-right">Vencido (Mensal)</th>
                                            <th className="px-4 py-2 text-right">Total Mensal</th>
                                        </tr>
                                    </thead>
                                    <tbody>
                                        {Object.entries(financeStats.serviceBreakdown).map(([name, data]: [string, any]) => (
                                            <tr key={name} className="group hover:bg-gray-50 dark:hover:bg-slate-800 transition-colors">
                                                <td className="px-4 py-4 rounded-l-2xl bg-gray-50 dark:bg-slate-800/50"><span className="font-black text-sm text-gray-800 dark:text-gray-200">{name}</span></td>
                                                <td className="px-4 py-4 bg-gray-50 dark:bg-slate-800/50"><span className="font-bold text-sm text-indigo-600">{data.monthlyCount}</span></td>
                                                <td className="px-4 py-4 bg-gray-50 dark:bg-slate-800/50 text-right font-bold text-orange-400 italic text-xs">R$ {data.pending.toFixed(2).replace('.', ',')}</td>
                                                <td className="px-4 py-4 rounded-r-2xl bg-gray-50 dark:bg-slate-800/50 text-right font-black text-indigo-600">R$ {data.revenue.toFixed(2).replace('.', ',')}</td>
                                            </tr>
                                        ))}
                                    </tbody>
                                </table>
                            </div>
                        </div>

                        {/* SEÇÃO SEPARADA: CONTAS NÃO MENSAIS (3+ MESES · 50% OFF) */}
                        <div className="bg-white dark:bg-slate-900 p-8 rounded-[2.5rem] border-2 border-purple-200 dark:border-purple-900/40 shadow-sm space-y-6">
                            <div className="flex flex-col sm:flex-row sm:items-center sm:justify-between gap-2">
                                <div className="flex flex-col gap-1">
                                    <h3 className="text-xl font-black text-gray-900 dark:text-white flex items-center gap-2">
                                        <Layers size={22} className="text-purple-600" />
                                        Contas Não Mensais (Planos de 3+ Meses)
                                    </h3>
                                    <p className="text-xs font-bold text-purple-500 uppercase tracking-widest">
                                        Cálculo separado das contas mensais · Valor = (Mensal × Meses) - 50% a partir de 3 meses
                                    </p>
                                </div>
                                <span className="self-start sm:self-center px-3 py-1.5 rounded-xl bg-purple-50 dark:bg-purple-900/30 text-purple-700 dark:text-purple-300 text-[10px] font-black uppercase">
                                    {financeStats.nonMonthly.activeCount} ativos · {financeStats.nonMonthly.expiredCount} vencidos
                                </span>
                            </div>

                            <div className="grid grid-cols-1 md:grid-cols-3 gap-4">
                                <div className="bg-gradient-to-br from-purple-600 to-fuchsia-700 p-6 rounded-3xl text-white shadow-lg">
                                    <p className="text-[10px] font-black uppercase text-purple-100 tracking-widest">Lucro Bruto (Não Mensais)</p>
                                    <h4 className="text-3xl font-black mt-1">R$ {formatCurrency(financeStats.nonMonthly.grossTotal)}</h4>
                                    <p className="text-xs font-bold text-purple-100 mt-2">
                                        Equiv. mensal: R$ {formatCurrency(financeStats.nonMonthly.monthlyEquivalentGross)}/mês
                                    </p>
                                </div>

                                <div className="bg-red-50 dark:bg-red-900/20 p-6 rounded-3xl border border-red-100 dark:border-red-900/30">
                                    <p className="text-[10px] font-black uppercase text-red-500 tracking-widest">Custos Proporcionais (Não Mensais)</p>
                                    <h4 className="text-3xl font-black text-red-600 mt-1">- R$ {formatCurrency(financeStats.nonMonthly.costTotal)}</h4>
                                    <p className="text-xs font-bold text-red-400 mt-2">
                                        Equiv. mensal: - R$ {formatCurrency(financeStats.nonMonthly.monthlyEquivalentCost)}/mês
                                    </p>
                                </div>

                                <div className={`p-6 rounded-3xl border ${financeStats.nonMonthly.netTotal >= 0 ? 'bg-emerald-50 dark:bg-emerald-900/20 border-emerald-200 dark:border-emerald-900/30' : 'bg-red-50 dark:bg-red-900/20 border-red-200'}`}>
                                    <p className="text-[10px] font-black uppercase text-emerald-600 dark:text-emerald-300 tracking-widest">Lucro Líquido (Não Mensais)</p>
                                    <h4 className={`text-3xl font-black mt-1 ${financeStats.nonMonthly.netTotal >= 0 ? 'text-emerald-700 dark:text-emerald-300' : 'text-red-700'}`}>
                                        R$ {formatCurrency(financeStats.nonMonthly.netTotal)}
                                    </h4>
                                    <p className="text-xs font-bold text-emerald-600 dark:text-emerald-400 mt-2">
                                        Equiv. mensal: R$ {formatCurrency(financeStats.nonMonthly.monthlyEquivalentNet)}/mês (Orion 100%)
                                    </p>
                                </div>
                            </div>

                            <div className="overflow-x-auto">
                                <table className="w-full text-left border-separate border-spacing-y-2">
                                    <thead>
                                        <tr className="text-[10px] font-black uppercase text-purple-400 tracking-widest">
                                            <th className="px-4 py-2">App</th>
                                            <th className="px-4 py-2">Tabela -50% (3M / 6M / 12M)</th>
                                            <th className="px-4 py-2">Ativos (3M / 6M / 12M+)</th>
                                            <th className="px-4 py-2 text-right">Bruto Não Mensal</th>
                                            <th className="px-4 py-2 text-right">Custo Proporcional</th>
                                            <th className="px-4 py-2 text-right">Líquido Não Mensal</th>
                                        </tr>
                                    </thead>
                                    <tbody>
                                        {financeStats.nonMonthly.byService.map((row) => (
                                            <tr key={row.service} className="group hover:bg-purple-50/40 dark:hover:bg-slate-800 transition-colors">
                                                <td className="px-4 py-4 rounded-l-2xl bg-purple-50/50 dark:bg-slate-800/50">
                                                    <span className="font-black text-sm text-gray-800 dark:text-gray-200">{row.service}</span>
                                                    <span className="block text-[10px] font-bold text-gray-400">
                                                        Base mensal: R$ {formatCurrency(row.monthlyUnitPrice)}
                                                    </span>
                                                </td>
                                                <td className="px-4 py-4 bg-purple-50/50 dark:bg-slate-800/50 text-xs font-bold text-purple-700 dark:text-purple-300">
                                                    R$ {formatCurrency(row.unit3m)} / R$ {formatCurrency(row.unit6m)} / R$ {formatCurrency(row.unit12m)}
                                                </td>
                                                <td className="px-4 py-4 bg-purple-50/50 dark:bg-slate-800/50 text-xs font-bold text-gray-700 dark:text-gray-300">
                                                    <span className="font-black text-purple-700 dark:text-purple-300">{row.activeCount}</span>
                                                    <span className="text-[10px] text-gray-400 ml-1.5">
                                                        ({row.tier3Count} / {row.tier6Count} / {row.tier12PlusCount})
                                                    </span>
                                                </td>
                                                <td className="px-4 py-4 bg-purple-50/50 dark:bg-slate-800/50 text-right font-black text-purple-700 dark:text-purple-300">
                                                    R$ {formatCurrency(row.grossTotal)}
                                                </td>
                                                <td className="px-4 py-4 bg-purple-50/50 dark:bg-slate-800/50 text-right font-bold text-red-500 text-xs">
                                                    - R$ {formatCurrency(row.costTotal)}
                                                </td>
                                                <td className={`px-4 py-4 rounded-r-2xl bg-purple-50/50 dark:bg-slate-800/50 text-right font-black ${row.netTotal >= 0 ? 'text-emerald-600 dark:text-emerald-400' : 'text-red-600'}`}>
                                                    R$ {formatCurrency(row.netTotal)}
                                                </td>
                                            </tr>
                                        ))}
                                    </tbody>
                                </table>
                            </div>
                        </div>

                        <div className="bg-white dark:bg-slate-900 p-8 rounded-[2.5rem] border border-indigo-100 dark:border-slate-800 shadow-sm space-y-8">
                            <div className="flex justify-between items-center">
                                <div className="flex flex-col gap-1">
                                    <h3 className="text-xl font-black text-gray-900 dark:text-white">Projeção Mensal e Escala</h3>
                                    <p className="text-xs font-bold text-indigo-400 uppercase tracking-widest">Análise baseada em assinaturas de 1 mês</p>
                                </div>
                                <button onClick={handleResetProjection} className={`flex items-center gap-2 px-6 py-4 rounded-full text-[10px] font-black uppercase transition-all shadow-md border-2 ${isConfirmingReset ? 'bg-red-600 text-white border-red-700 animate-pulse' : 'bg-red-50 text-red-600 border-red-100 hover:bg-red-100 active:scale-95'}`}>{isConfirmingReset ? <AlertTriangle size={16} /> : <Eraser size={16} />}{isConfirmingReset ? "CONFIRMAR?" : "RESETAR PROJEÇÃO"}</button>
                            </div>

                            <div className="grid grid-cols-1 md:grid-cols-2 gap-8">
                                <div className="space-y-6">
                                    <div className="flex items-center justify-between p-5 bg-emerald-50 dark:bg-emerald-900/20 rounded-2xl border border-emerald-100">
                                        <div className="flex items-center gap-4">
                                            <div className="p-3 bg-white dark:bg-slate-800 rounded-xl shadow-sm text-emerald-600"><Users size={24} /></div>
                                            <div><p className="text-[10px] font-black uppercase text-emerald-700">Novas Assinaturas (Mês)</p><h5 className="text-xl font-black text-emerald-900 dark:text-emerald-100">+{financeStats.newClientsThisMonth}</h5></div>
                                        </div>
                                        <div className="text-emerald-600"><TrendingUp size={28} /></div>
                                    </div>
                                    <div className="flex items-center justify-between p-5 bg-red-50 dark:bg-red-900/20 rounded-2xl border border-red-100">
                                        <div className="flex items-center gap-4">
                                            <div className="p-3 bg-white dark:bg-slate-800 rounded-xl shadow-sm text-red-600"><UsersRound size={24} /></div>
                                            <div><p className="text-[10px] font-black uppercase text-red-700">Assinaturas Canceladas / Churn</p><h5 className="text-xl font-black text-red-900 dark:text-red-100">-{financeStats.churnCount} Assinaturas</h5></div>
                                        </div>
                                        <div className="text-red-600 text-xs font-black uppercase">{financeStats.churnRate.toFixed(1)}% Taxa</div>
                                    </div>
                                </div>

                                <div className="bg-indigo-50 dark:bg-slate-800 p-8 rounded-3xl border border-indigo-100 flex flex-col justify-center text-center space-y-4">
                                    <p className="text-xs font-black text-indigo-400 uppercase tracking-widest">Estimativa de Faturamento Mensal ({projectionMonths} {projectionMonths === 1 ? 'mês' : 'meses'})</p>
                                    <h4 className="text-4xl font-black text-indigo-900 dark:text-indigo-100">R$ {financeStats.projection.toFixed(2).replace('.', ',')}</h4>
                                    <p className="text-xs text-indigo-400 font-bold max-w-[200px] mx-auto">Cálculo baseado no ticket médio mensal de R$ {financeStats.averageTicket.toFixed(2)} e saldo líquido de crescimento.</p>
                                    <div className="pt-4 flex justify-center gap-2">
                                        {[1, 3, 6, 12].map(m => (
                                            <button key={m} onClick={() => setProjectionMonths(m)} className={`px-4 py-2 rounded-xl text-[10px] font-black uppercase transition-all ${projectionMonths === m ? 'bg-indigo-600 text-white' : 'bg-white text-indigo-600 shadow-sm border border-indigo-50'}`}>{m === 12 ? '1Y' : `${m}M`}</button>
                                        ))}
                                    </div>
                                </div>
                            </div>
                        </div>

                        {/* CUSTOS DAS CONTAS */}
                        {Object.keys(financeStats.accountCosts).length > 0 && (
                            <div className="bg-white dark:bg-slate-900 p-8 rounded-[2.5rem] border border-red-100 dark:border-red-900/20 shadow-sm space-y-6">
                                <div className="flex flex-col sm:flex-row justify-between items-start sm:items-center gap-2">
                                    <div className="flex flex-col gap-1">
                                        <h3 className="text-xl font-black text-gray-900 dark:text-white">💰 Custos das Contas</h3>
                                        <p className="text-xs font-bold text-red-400 uppercase tracking-widest">
                                            Gastos por ciclo: Viki Pass (R$ 38,99), IQIYI (R$ 9,99), WeTV (R$ 16,90) e Youku (R$ 19,90) — 100% Orion
                                        </p>
                                    </div>
                                    <button
                                        type="button"
                                        onClick={() => setShowIndividualAccounts(!showIndividualAccounts)}
                                        className="px-4 py-2 rounded-xl bg-red-50 dark:bg-red-900/30 hover:bg-red-100 text-red-700 dark:text-red-300 text-xs font-black uppercase transition-all flex items-center gap-1.5"
                                    >
                                        <Clock size={14} />
                                        {showIndividualAccounts ? 'Ocultar Contas Individuais' : 'Ver Vencimento de Cada Conta'}
                                    </button>
                                </div>
                                <div className="overflow-x-auto">
                                    <table className="w-full text-left border-separate border-spacing-y-2">
                                        <thead>
                                            <tr className="text-[10px] font-black uppercase text-red-300 tracking-widest">
                                                <th className="px-4 py-2">Serviço</th>
                                                <th className="px-4 py-2">Qtd Contas</th>
                                                <th className="px-4 py-2 text-right">Custo/Ciclo</th>
                                                <th className="px-4 py-2 text-right">Ciclo</th>
                                                <th className="px-4 py-2 text-right">Custo Mensal</th>
                                                <th className="px-4 py-2 text-right">Total Mensal</th>
                                            </tr>
                                        </thead>
                                        <tbody>
                                            {Object.entries(financeStats.accountCosts).map(([name, data]: [string, any]) => (
                                                <tr key={name} className="group hover:bg-red-50/50 dark:hover:bg-red-900/10 transition-colors">
                                                    <td className="px-4 py-4 rounded-l-2xl bg-red-50/50 dark:bg-red-900/10"><span className="font-black text-sm text-gray-800 dark:text-gray-200">{name}</span></td>
                                                    <td className="px-4 py-4 bg-red-50/50 dark:bg-red-900/10"><span className="font-bold text-sm text-red-600">{data.count}</span></td>
                                                    <td className="px-4 py-4 bg-red-50/50 dark:bg-red-900/10 text-right font-bold text-red-400 text-xs">R$ {formatCurrency(data.cycleCost)}</td>
                                                    <td className="px-4 py-4 bg-red-50/50 dark:bg-red-900/10 text-right font-bold text-red-400 text-xs">{data.cycleDays} dias</td>
                                                    <td className="px-4 py-4 bg-red-50/50 dark:bg-red-900/10 text-right font-bold text-red-400 text-xs">R$ {formatCurrency(data.monthlyCostPerAccount)}</td>
                                                    <td className="px-4 py-4 rounded-r-2xl bg-red-50/50 dark:bg-red-900/10 text-right font-black text-red-600">R$ {formatCurrency(data.totalCost)}</td>
                                                </tr>
                                            ))}
                                            <tr className="bg-red-100 dark:bg-red-900/30">
                                                <td colSpan={5} className="px-4 py-4 rounded-l-2xl font-black text-red-800 dark:text-red-200 uppercase text-xs">Total Custos Contas</td>
                                                <td className="px-4 py-4 rounded-r-2xl text-right font-black text-red-700 dark:text-red-300 text-lg">R$ {formatCurrency(financeStats.totalAccountCosts)}</td>
                                            </tr>
                                        </tbody>
                                    </table>
                                </div>

                                {showIndividualAccounts && (
                                    <div className="pt-4 border-t border-red-100 dark:border-red-900/30 space-y-3 animate-fade-in">
                                        <div className="flex justify-between items-center">
                                            <h4 className="text-sm font-black text-gray-800 dark:text-white uppercase tracking-wider flex items-center gap-1.5">
                                                <Calendar size={15} className="text-red-500" />
                                                Vencimento e Custos de Cada Conta Ativa ({credentials.filter(c => c.isVisible).length})
                                            </h4>
                                        </div>
                                        <div className="overflow-x-auto">
                                            <table className="w-full text-left">
                                                <thead>
                                                    <tr className="text-[10px] font-black uppercase text-gray-400 border-b border-gray-100 dark:border-slate-800">
                                                        <th className="px-3 py-2">App</th>
                                                        <th className="px-3 py-2">E-mail da Conta</th>
                                                        <th className="px-3 py-2">Início do Ciclo</th>
                                                        <th className="px-3 py-2">Vencimento</th>
                                                        <th className="px-3 py-2">Status</th>
                                                        <th className="px-3 py-2 text-right">Custo / Ciclo</th>
                                                        <th className="px-3 py-2 text-right">Quem Paga</th>
                                                    </tr>
                                                </thead>
                                                <tbody className="divide-y divide-gray-100 dark:divide-slate-800">
                                                    {credentials
                                                        .filter(c => c.isVisible)
                                                        .map(c => {
                                                            const expiry = getAccountExpiryDate(c.publishedAt, c.service);
                                                            const daysLeft = getAccountDaysRemaining(c.publishedAt, c.service);
                                                            const cost = getAccountCost(c.service);
                                                            const split = getCostSplit(c.service);
                                                            return (
                                                                <tr key={c.id} className="text-sm">
                                                                    <td className="px-3 py-2.5 font-bold text-gray-800 dark:text-gray-200">
                                                                        <span className="px-2 py-0.5 rounded bg-red-50 dark:bg-red-900/30 text-red-700 dark:text-red-300 font-black text-[11px]">
                                                                            {c.service}
                                                                        </span>
                                                                    </td>
                                                                    <td className="px-3 py-2.5 font-mono text-xs text-gray-700 dark:text-gray-300">
                                                                        {c.email}
                                                                    </td>
                                                                    <td className="px-3 py-2.5 text-xs text-gray-500">
                                                                        {new Date(c.publishedAt).toLocaleDateString()}
                                                                    </td>
                                                                    <td className="px-3 py-2.5 text-xs font-bold text-gray-800 dark:text-white">
                                                                        {expiry.toLocaleDateString()}
                                                                    </td>
                                                                    <td className="px-3 py-2.5 text-xs">
                                                                        {daysLeft < 0 ? (
                                                                            <span className="px-2 py-0.5 rounded-lg bg-red-100 text-red-700 font-black text-[10px] uppercase">
                                                                                Vencida há {Math.abs(daysLeft)}d
                                                                            </span>
                                                                        ) : daysLeft <= 5 ? (
                                                                            <span className="px-2 py-0.5 rounded-lg bg-amber-100 text-amber-800 font-black text-[10px] uppercase">
                                                                                Vence em {daysLeft}d
                                                                            </span>
                                                                        ) : (
                                                                            <span className="px-2 py-0.5 rounded-lg bg-emerald-100 text-emerald-800 font-black text-[10px] uppercase">
                                                                                Em dia ({daysLeft}d)
                                                                            </span>
                                                                        )}
                                                                    </td>
                                                                    <td className="px-3 py-2.5 text-right font-black text-red-600">
                                                                        {cost > 0 ? `R$ ${formatCurrency(cost)}` : 'R$ 0,00'}
                                                                    </td>
                                                                    <td className="px-3 py-2.5 text-right text-xs font-bold text-gray-500">
                                                                        {cost === 0 ? '-' : 'Orion 100%'}
                                                                    </td>
                                                                </tr>
                                                            );
                                                        })}
                                                </tbody>
                                            </table>
                                        </div>
                                    </div>
                                )}
                            </div>
                        )}

                        {/* GASTOS COM ANÚNCIOS */}
                        <div className="bg-white dark:bg-slate-900 p-8 rounded-[2.5rem] border border-amber-100 dark:border-amber-900/20 shadow-sm space-y-6">
                            <div className="flex justify-between items-center">
                                <div className="flex flex-col gap-1">
                                    <h3 className="text-xl font-black text-gray-900 dark:text-white">📢 Gastos com Anúncios</h3>
                                    <p className="text-xs font-bold text-amber-400 uppercase tracking-widest">Investimento em marketing e tráfego pago</p>
                                </div>
                                <button
                                    onClick={() => setAdSpendEnabled(!adSpendEnabled)}
                                    className={`px-6 py-3 rounded-full text-xs font-black uppercase transition-all ${adSpendEnabled ? 'bg-amber-500 text-white shadow-lg shadow-amber-200' : 'bg-gray-100 text-gray-400'}`}
                                >
                                    {adSpendEnabled ? 'Ativado' : 'Desativado'}
                                </button>
                            </div>

                            <div className="grid grid-cols-1 md:grid-cols-3 gap-4">
                                <div className="space-y-2">
                                    <label className="text-[10px] font-black uppercase text-gray-400 ml-1">Valor por Dia (R$)</label>
                                    <input
                                        type="number"
                                        step="0.01"
                                        min="0"
                                        value={adSpendPerDay}
                                        onChange={e => setAdSpendPerDay(parseFloat(e.target.value) || 0)}
                                        disabled={!adSpendEnabled}
                                        className={`w-full bg-gray-50 dark:bg-slate-800 p-4 rounded-2xl border-2 border-transparent focus:border-amber-500 outline-none font-bold text-lg ${!adSpendEnabled && 'opacity-50'}`}
                                    />
                                </div>
                                <div className="bg-amber-50 dark:bg-amber-900/20 p-5 rounded-2xl flex flex-col justify-center">
                                    <p className="text-[10px] font-black uppercase text-amber-600">Gasto Mensal (30 dias)</p>
                                    <p className="text-2xl font-black text-amber-700 dark:text-amber-300">R$ {formatCurrency(financeStats.monthlyAdSpend)}</p>
                                </div>
                                <div className="bg-gray-50 dark:bg-slate-800 p-5 rounded-2xl flex flex-col justify-center">
                                    <p className="text-[10px] font-black uppercase text-gray-400">Responsável (100%)</p>
                                    <p className="text-sm font-bold text-gray-600">Orion: R$ {formatCurrency(financeStats.orion.adSpend)}</p>
                                </div>
                            </div>
                        </div>

                        {/* RESULTADO ORION (100%) */}
                        <div className="bg-white dark:bg-slate-900 p-8 rounded-[2.5rem] border border-emerald-100 dark:border-emerald-900/20 shadow-sm space-y-6">
                            <div className="flex flex-col gap-1">
                                <h3 className="text-xl font-black text-gray-900 dark:text-white">💼 Resultado Financeiro (Orion)</h3>
                                <p className="text-xs font-bold text-emerald-400 uppercase tracking-widest">100% das receitas e 100% dos gastos</p>
                            </div>

                            <div className="grid grid-cols-1 gap-6">
                                {/* ORION */}
                                <div className="bg-gradient-to-br from-blue-50 to-indigo-50 dark:from-blue-900/20 dark:to-indigo-900/20 p-6 rounded-3xl border border-blue-100 dark:border-blue-800 space-y-4">
                                    <div className="flex items-center gap-3">
                                        <div className="w-12 h-12 bg-blue-600 rounded-2xl flex items-center justify-center text-white font-black text-lg shadow-lg">O</div>
                                        <div>
                                            <h4 className="font-black text-blue-900 dark:text-blue-100">Orion</h4>
                                            <p className="text-[10px] font-bold text-blue-400 uppercase">100% Receitas • 100% Custos e Anúncios</p>
                                        </div>
                                    </div>
                                    <div className="space-y-2">
                                        <div className="flex justify-between items-center p-3 bg-white/50 dark:bg-slate-800/50 rounded-xl">
                                            <span className="text-xs font-bold text-gray-500">Receita (100%)</span>
                                            <span className="font-black text-emerald-600">+ R$ {formatCurrency(financeStats.orion.revenue)}</span>
                                        </div>
                                        <div className="flex justify-between items-center p-3 bg-white/50 dark:bg-slate-800/50 rounded-xl">
                                            <span className="text-xs font-bold text-gray-500">Custos Contas (100%)</span>
                                            <span className="font-black text-red-500">- R$ {formatCurrency(financeStats.orion.costs)}</span>
                                        </div>
                                        <div className="flex justify-between items-center p-3 bg-white/50 dark:bg-slate-800/50 rounded-xl">
                                            <span className="text-xs font-bold text-gray-500">Anúncios (100%)</span>
                                            <span className="font-black text-amber-500">- R$ {formatCurrency(financeStats.orion.adSpend)}</span>
                                        </div>
                                        <div className={`flex justify-between items-center p-4 rounded-xl ${financeStats.orion.profit >= 0 ? 'bg-emerald-100 dark:bg-emerald-900/30' : 'bg-red-100 dark:bg-red-900/30'}`}>
                                            <span className="text-xs font-black uppercase text-gray-600">Lucro Líquido</span>
                                            <span className={`font-black text-xl ${financeStats.orion.profit >= 0 ? 'text-emerald-700' : 'text-red-700'}`}>R$ {formatCurrency(financeStats.orion.profit)}</span>
                                        </div>
                                    </div>
                                </div>
                            </div>

                            {/* RESUMO GERAL */}
                            <div className="bg-gradient-to-r from-emerald-500 to-teal-600 p-6 rounded-3xl text-white shadow-xl">
                                <div className="grid grid-cols-1 md:grid-cols-5 gap-4 text-center items-center">
                                    <div>
                                        <p className="text-[10px] font-black uppercase text-emerald-100">Receita Total (Bruto)</p>
                                        <p className="text-2xl font-black">R$ {formatCurrency(financeStats.grossRevenue)}</p>
                                    </div>
                                    <div>
                                        <p className="text-[10px] font-black uppercase text-emerald-100">Custos Contas</p>
                                        <p className="text-2xl font-black">- R$ {formatCurrency(financeStats.totalAccountCosts)}</p>
                                    </div>
                                    <div>
                                        <p className="text-[10px] font-black uppercase text-emerald-100">Anúncios</p>
                                        <p className="text-2xl font-black">- R$ {formatCurrency(financeStats.monthlyAdSpend)}</p>
                                    </div>
                                    <div className="bg-white/20 rounded-2xl p-3">
                                        <p className="text-[10px] font-black uppercase text-white">Lucro Líquido Total</p>
                                        <p className="text-2xl lg:text-3xl font-black">R$ {formatCurrency(financeStats.totalProfit)}</p>
                                    </div>
                                    <div className="bg-cyan-900/30 border border-cyan-200/30 rounded-2xl p-3">
                                        <p className="text-[10px] font-black uppercase text-cyan-100">Valor Estimado (Mensal)</p>
                                        <p className="text-xl font-black text-white">R$ {formatCurrency(financeStats.estimated.estimatedMonthlyGross)}</p>
                                        <p className="text-[10px] font-bold text-cyan-100">Líq. Est.: R$ {formatCurrency(financeStats.estimated.estimatedMonthlyNet)}</p>
                                    </div>
                                </div>
                            </div>
                        </div>
                        </div>
                        )}
                    </div>
                )}

                {activeTab === 'trash' && (
                    <div className="space-y-6 animate-fade-in pb-32">
                        <div className="bg-white dark:bg-slate-900 p-8 rounded-[2.5rem] border border-red-100 dark:border-red-900/20 shadow-sm space-y-4">
                            <div className="flex items-center gap-3">
                                <div className="p-3 bg-red-50 text-red-500 rounded-2xl"><Trash2 size={24} /></div>
                                <div>
                                    <h3 className="text-xl font-black text-gray-900 dark:text-white leading-none">Lixeira de Clientes</h3>
                                    <p className="text-xs font-bold text-red-400 uppercase tracking-widest mt-1">Clientes removidos da base ativa</p>
                                </div>
                            </div>
                        </div>

                        {deletedClientsList.length === 0 ? (
                            <div className="text-center py-20 bg-gray-50 dark:bg-slate-900 rounded-[2.5rem] border-2 border-dashed border-gray-200 dark:border-slate-800">
                                <Trash2 className="w-16 h-16 text-gray-200 dark:text-slate-800 mx-auto mb-4" />
                                <p className="text-gray-400 font-bold uppercase tracking-widest text-sm">Lixeira vazia</p>
                            </div>
                        ) : (
                            <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
                                {deletedClientsList.map(client => (
                                    <div key={client.id} className="bg-white dark:bg-slate-900 rounded-[2.5rem] p-6 shadow-sm border border-red-100 dark:border-red-900/30 flex flex-col hover:border-red-200 dark:hover:border-red-800 transition-all opacity-90 hover:opacity-100">
                                        <div className="flex justify-between items-start mb-4">
                                            <div className="min-w-0">
                                                <h3 className="font-black text-gray-900 dark:text-white text-lg truncate leading-tight line-through opacity-60">{client.client_name || 'Sem Nome'}</h3>
                                                <p className="text-xs font-bold text-red-400 mt-1 flex items-center gap-1.5">
                                                    <Phone size={12} /> {client.phone_number}
                                                    <span className="bg-red-600 text-white px-2 py-0.5 rounded-md text-[9px] uppercase tracking-widest ml-2">Removido</span>
                                                </p>
                                                {(() => {
                                                    const delDate = getClientDeletionDate(client);
                                                    const delDays = getDaysSinceExpiration(delDate);
                                                    return (
                                                        <p className="mt-1.5 text-[10px] font-black text-red-500 dark:text-red-400 flex items-center gap-1">
                                                            <Clock size={11} /> Excluído em: {formatDeletionDateDisplay(delDate)} ({formatDurationLapsed(delDays)})
                                                        </p>
                                                    );
                                                })()}
                                            </div>
                                            <div className="flex flex-wrap gap-2">
                                                <button onClick={() => { setClientForm({ ...client, subscriptions: normalizeSubscriptions(client.subscriptions, client.duration_months) }); setClientModalOpen(true); }} className="px-4 py-3 rounded-xl bg-purple-100 text-purple-700 font-black text-xs uppercase hover:bg-purple-200 transition-all flex items-center gap-2" title="Ver Detalhes">
                                                    <Eye size={16} /> Ver
                                                </button>
                                                <button onClick={() => handleRestoreClient(client)} className="px-4 py-3 rounded-xl bg-indigo-100 text-indigo-700 font-black text-xs uppercase hover:bg-indigo-600 hover:text-white transition-all flex items-center gap-2" title="Restaurar">
                                                    <Undo2 size={16} /> Restaurar
                                                </button>
                                                <button onClick={() => setPermanentDeleteTarget(client)} className="px-4 py-3 rounded-xl bg-red-100 text-red-700 font-black text-xs uppercase hover:bg-red-600 hover:text-white transition-all flex items-center gap-2" title="Apagar Permanentemente">
                                                    <Trash2 size={16} /> Excluir
                                                </button>
                                            </div>
                                        </div>

                                        <div className="space-y-3 mb-4">
                                            {(normalizeSubscriptions(client.subscriptions || [], client.duration_months) as string[]).map((sub, i) => {
                                                const parts = sub.split('|');
                                                const serviceName = parts[0];
                                                const expiry = calculateExpiry(parts[1], parseInt(parts[3] || '1'));
                                                const daysLeft = getDaysRemaining(expiry);

                                                // Tolerance Check
                                                const toleranceDate = parts[4] ? new Date(parts[4]) : null;
                                                const now = new Date();
                                                if (toleranceDate) toleranceDate.setHours(23, 59, 59, 999);
                                                const isInTolerance = toleranceDate && toleranceDate.getTime() >= now.getTime();
                                                const toleranceDaysLeft = toleranceDate ? Math.ceil((toleranceDate.getTime() - now.getTime()) / (1000 * 60 * 60 * 24)) : 0;

                                                let statusColor = daysLeft < 0
                                                    ? (isInTolerance ? "bg-indigo-50 dark:bg-indigo-900/20 text-indigo-600 dark:text-indigo-400 border-indigo-100 dark:border-indigo-900/30" : "bg-red-50 dark:bg-red-900/20 text-red-600 dark:text-red-400 border-red-100 dark:border-red-900/30")
                                                    : (daysLeft <= 5 ? "bg-amber-50 dark:bg-amber-900/20 text-amber-600 dark:text-amber-400 border-amber-100 dark:border-amber-900/30" : "bg-green-50 dark:bg-green-900/20 text-green-700 dark:text-green-400 border-green-100 dark:border-green-900/30");

                                                return (
                                                    <div key={i} className={`p-4 rounded-2xl border flex flex-col gap-3 transition-all ${statusColor} opacity-75`}>
                                                        <div className="flex justify-between items-center">
                                                            <div className="flex flex-col">
                                                                <span className="font-black text-xs uppercase tracking-wider">{serviceName}</span>
                                                                <span className="text-[10px] font-bold opacity-80">
                                                                    {isInTolerance
                                                                        ? `Em Tolerância (${toleranceDaysLeft}d)`
                                                                        : (daysLeft < 0 ? 'Vencido há ' + Math.abs(daysLeft) + 'd' : `Vence em ${expiry.toLocaleDateString()} (${daysLeft}d)`)}
                                                                </span>
                                                            </div>
                                                        </div>
                                                    </div>
                                                );
                                            })}
                                        </div>
                                    </div>
                                ))}
                            </div>
                        )}
                    </div>
                )}

                {activeTab === 'buscar_login' && (
                    <div className="space-y-6 animate-fade-in pb-32">
                        <div className="bg-white dark:bg-slate-900 p-8 rounded-[2.5rem] shadow-sm border border-indigo-100 dark:border-slate-800 space-y-6">
                            <div className="flex flex-col gap-2">
                                <h2 className="text-2xl font-black text-gray-900 dark:text-white">Buscar Acessos</h2>
                                <p className="text-sm text-indigo-400 font-bold uppercase tracking-widest">Localize logins de assinaturas por cliente</p>
                            </div>
                            <div className="relative group">
                                <div className="absolute inset-y-0 left-0 pl-5 flex items-center pointer-events-none"><Search className="text-indigo-400 group-focus-within:text-indigo-600 transition-colors" size={24} /></div>
                                <input className="w-full bg-indigo-50 dark:bg-slate-800 pl-14 pr-5 py-5 rounded-2xl font-black text-lg outline-none border-2 border-transparent focus:border-indigo-600 transition-all shadow-inner" placeholder="Nome ou WhatsApp do cliente..." value={loginSearchQuery} onChange={e => setLoginSearchQuery(e.target.value)} />
                            </div>
                        </div>
                        <div className="space-y-4">
                            {loginSearchResults.length === 0 && loginSearchQuery.length >= 2 ? (
                                <div className="text-center py-20 bg-white/50 rounded-3xl border border-dashed border-indigo-200"><Fingerprint className="mx-auto w-16 h-16 text-indigo-200 mb-4" /><p className="text-indigo-400 font-black uppercase tracking-tighter">Nenhum cliente encontrado</p></div>
                            ) : (
                                loginSearchResults.map((res, i) => (
                                    <div key={i} className="bg-white dark:bg-slate-900 rounded-[2.5rem] p-6 shadow-sm border border-indigo-100 dark:border-slate-800 animate-slide-up">
                                        <div className="flex justify-between items-center mb-6 px-2"><div><h4 className="font-black text-xl text-gray-900 dark:text-white leading-none">{res.clientName}</h4><p className="text-xs font-bold text-indigo-400 mt-1 flex items-center gap-1.5"><Phone size={12} /> {res.phoneNumber}</p></div><div className="bg-indigo-50 text-indigo-600 px-4 py-2 rounded-xl text-[10px] font-black uppercase tracking-widest">{res.accesses.length} Assinaturas</div></div>
                                        <div className="overflow-x-auto">
                                            <table className="w-full text-left border-separate border-spacing-y-2">
                                                <thead>
                                                    <tr className="text-[10px] font-black uppercase text-indigo-300 tracking-widest">
                                                        <th className="px-4 py-2">Aplicativo</th>
                                                        <th className="px-4 py-2">Status</th>
                                                        <th className="px-4 py-2">E-mail de Acesso</th>
                                                        <th className="px-4 py-2">Senha</th>
                                                        <th className="px-4 py-2 text-right">Acao</th>
                                                    </tr>
                                                </thead>
                                                <tbody>
                                                    {res.accesses.map((acc, idx) => {
                                                        const isVikiAccess = acc.serviceLower.includes('viki');
                                                        const isIqiyiAccess = acc.serviceLower.includes('iqiyi');
                                                        const isTvSupportedAccess = isVikiAccess || isIqiyiAccess;
                                                        const canStartTvAutomation = isTvSupportedAccess && acc.hasCredential;

                                                        return (
                                                        <tr key={idx} className={`group hover:bg-gray-50 dark:hover:bg-slate-800 transition-colors ${acc.isExpired ? 'opacity-60' : ''}`}>
                                                            <td className="px-4 py-4 rounded-l-2xl bg-gray-50 dark:bg-slate-800/50">
                                                                <span className="font-black text-sm text-gray-800 dark:text-gray-200">{acc.serviceName}</span>
                                                            </td>
                                                            <td className="px-4 py-4 bg-gray-50 dark:bg-slate-800/50">
                                                                <span className={`px-2.5 py-1 rounded-lg text-[9px] font-black uppercase border ${acc.isExpired ? 'bg-red-50 text-red-600 border-red-100' : 'bg-green-50 text-green-700 border-green-100'}`}>
                                                                    {acc.isExpired ? 'Expirada' : 'Ativa'}
                                                                </span>
                                                            </td>
                                                            <td className="px-4 py-4 bg-gray-50 dark:bg-slate-800/50">
                                                                <span className="font-mono text-xs font-bold text-indigo-600 dark:text-indigo-400">{acc.login}</span>
                                                            </td>
                                                            <td className="px-4 py-4 bg-gray-50 dark:bg-slate-800/50">
                                                                <span className="font-mono text-xs font-bold text-indigo-600 dark:text-indigo-400">{acc.password}</span>
                                                            </td>
                                                            <td className="px-4 py-4 rounded-r-2xl bg-gray-50 dark:bg-slate-800/50 text-right">
                                                                <div className="flex items-center justify-end gap-2">
                                                                    {isTvSupportedAccess && (
                                                                        <button
                                                                            onClick={() => openAdminVikiTvModal({
                                                                                clientId: res.clientId,
                                                                                clientName: res.clientName,
                                                                                phoneNumber: res.phoneNumber,
                                                                                serviceName: acc.serviceName,
                                                                                credentialEmail: acc.login,
                                                                                credentialPassword: acc.password
                                                                            })}
                                                                            disabled={!canStartTvAutomation}
                                                                            className={`p-2 rounded-lg transition-all shadow-sm ${canStartTvAutomation ? (isIqiyiAccess ? 'hover:bg-white text-emerald-500 hover:text-emerald-700' : 'hover:bg-white text-blue-500 hover:text-blue-700') : 'text-gray-300 cursor-not-allowed'}`}
                                                                            title={canStartTvAutomation ? `Conectar TV ${isIqiyiAccess ? 'IQIYI' : 'Viki'} com este acesso` : 'Acesso sem credencial vinculada'}
                                                                        >
                                                                            <Tv2 size={16} />
                                                                        </button>
                                                                    )}
                                                                <button
                                                                    onClick={() => copyToClipboard(`Login: ${acc.login} | Senha: ${acc.password}`, `copy-login-${i}-${idx}`)}
                                                                    className="p-2 hover:bg-white rounded-lg transition-all text-indigo-400 hover:text-indigo-600 shadow-sm"
                                                                    title="Copiar Login e Senha"
                                                                >
                                                                    {copiedId === `copy-login-${i}-${idx}` ? <Check size={16} className="text-green-500" /> : <Copy size={16} />}
                                                                </button>
                                                                </div>
                                                            </td>
                                                        </tr>
                                                        );
                                                    })}
                                                </tbody>
                                            </table>
                                        </div>
                                    </div>
                                ))
                            )}
                        </div>
                    </div>
                )}

                {activeTab === 'credentials' && (
                    <div className="space-y-6 animate-fade-in pb-32">
                        <div className="flex justify-between items-center px-2"><h3 className="font-bold text-xl flex items-center gap-2"><Key className="text-indigo-600" /> Gestão de Contas</h3><button onClick={() => { setCredForm({ service: SERVICES[0], email: '', password: '', isVisible: true, publishedAt: new Date().toISOString() }); setCredModalOpen(true); }} className="bg-indigo-600 text-white px-5 py-3 rounded-xl text-xs font-black uppercase flex items-center gap-2 shadow-lg"><Plus size={20} /> Nova Conta</button></div>
                        <div className="bg-white dark:bg-slate-900 p-6 rounded-3xl shadow-sm border border-indigo-100 dark:border-slate-800 space-y-4">
                            <div
                                onClick={() => setIsVikiAutomationExpanded(prev => !prev)}
                                className="flex flex-col md:flex-row md:items-center md:justify-between gap-3 cursor-pointer select-none"
                            >
                                <div>
                                    <h4 className="font-black text-gray-900 dark:text-white text-lg">Troca de senha Viki (Admin)</h4>
                                    <p className="text-[11px] font-bold text-indigo-400 uppercase tracking-wide">Selecione credenciais, informe a nova senha e execute em lote</p>
                                </div>
                                <div className="flex flex-wrap items-center gap-2">
                                    {isAdminVikiPasswordProcessing && (
                                        <span className="text-[10px] font-black uppercase px-2.5 py-1 rounded-xl bg-amber-100 text-amber-700 animate-pulse">
                                            Executando...
                                        </span>
                                    )}
                                    <span className="text-[10px] font-black uppercase px-3 py-1.5 rounded-xl bg-indigo-50 text-indigo-600">
                                        {adminVikiPasswordSelectedCount} selecionada(s)
                                    </span>
                                    <button
                                        type="button"
                                        onClick={(e) => {
                                            e.stopPropagation();
                                            setIsVikiAutomationExpanded(prev => !prev);
                                        }}
                                        className="px-3 py-1.5 rounded-xl text-[10px] font-black uppercase bg-indigo-50 hover:bg-indigo-100 text-indigo-700 border border-indigo-200 flex items-center gap-1 transition-all"
                                    >
                                        {isVikiAutomationExpanded ? 'Minimizar' : 'Expandir'}
                                        {isVikiAutomationExpanded ? <ChevronUp size={14} /> : <ChevronDown size={14} />}
                                    </button>
                                </div>
                            </div>

                            {isVikiAutomationExpanded && (
                            <>
                            <div className="grid grid-cols-1 md:grid-cols-4 gap-3">
                                <div className="md:col-span-2 relative">
                                    <input
                                        type="text"
                                        value={adminVikiPasswordIsAuto ? 'Sequencial Automático (eudoramaXX)' : adminVikiPasswordNewPassword}
                                        onChange={(e) => {
                                            setAdminVikiPasswordNewPassword(e.target.value);
                                            if (adminVikiPasswordError) setAdminVikiPasswordError(null);
                                        }}
                                        placeholder="Nova senha ou padrão"
                                        className={`w-full bg-indigo-50 dark:bg-slate-800 border border-indigo-100 dark:border-slate-700 rounded-xl px-4 py-3 text-sm font-bold outline-none focus:border-indigo-400 ${adminVikiPasswordIsAuto ? 'text-indigo-400 cursor-not-allowed' : ''}`}
                                        disabled={isAdminVikiPasswordProcessing || adminVikiPasswordIsAuto}
                                    />
                                    {adminVikiPasswordIsAuto && <div className="absolute right-3 top-1/2 -translate-y-1/2 bg-indigo-600 text-[9px] text-white px-2 py-1 rounded-md font-black uppercase shadow-sm">Ativo</div>}
                                </div>
                                <button
                                    onClick={() => setAdminVikiPasswordIsAuto(!adminVikiPasswordIsAuto)}
                                    disabled={isAdminVikiPasswordProcessing}
                                    className={`py-3 rounded-xl border-2 font-black text-[10px] uppercase tracking-wide transition-all ${adminVikiPasswordIsAuto ? 'bg-indigo-600 border-indigo-600 text-white shadow-md' : 'border-indigo-100 text-indigo-600 hover:bg-indigo-50'}`}
                                >
                                    {adminVikiPasswordIsAuto ? 'Senha Auto: ON' : 'Senha Auto: OFF'}
                                </button>
                                <button
                                    onClick={handleStartAdminVikiPasswordFlow}
                                    disabled={isAdminVikiPasswordProcessing || adminVikiPasswordCandidates.length === 0 || (!adminVikiPasswordIsAuto && !adminVikiPasswordNewPassword.trim())}
                                    className={`w-full py-3 rounded-xl text-white font-black text-xs uppercase tracking-wide transition-all ${isAdminVikiPasswordProcessing ? 'bg-indigo-300' : 'bg-indigo-600 hover:bg-indigo-700'} disabled:opacity-60 disabled:cursor-not-allowed shadow-lg`}
                                >
                                    {isAdminVikiPasswordProcessing ? 'Processando...' : 'Executar troca'}
                                </button>
                            </div>

                            <div className="flex flex-wrap items-center gap-2">
                                <button
                                    onClick={handleSelectAllAdminVikiPasswordCredentials}
                                    disabled={isAdminVikiPasswordProcessing || adminVikiPasswordCandidates.length === 0}
                                    className="px-3 py-2 rounded-xl text-[10px] font-black uppercase bg-indigo-50 text-indigo-600 border border-indigo-100 disabled:opacity-50 disabled:cursor-not-allowed"
                                >
                                    Selecionar todas
                                </button>
                                <button
                                    onClick={handleClearAdminVikiPasswordSelection}
                                    disabled={isAdminVikiPasswordProcessing || adminVikiPasswordSelectedCount === 0}
                                    className="px-3 py-2 rounded-xl text-[10px] font-black uppercase bg-gray-100 text-gray-600 border border-gray-200 disabled:opacity-50 disabled:cursor-not-allowed"
                                >
                                    Limpar selecao
                                </button>
                            </div>

                            {adminVikiPasswordError && (
                                <p className="text-xs font-bold text-red-600 bg-red-50 border border-red-100 rounded-xl p-3">{adminVikiPasswordError}</p>
                            )}

                            {adminVikiPasswordSummary && (
                                <p className="text-xs font-bold text-indigo-700 bg-indigo-50 border border-indigo-100 rounded-xl p-3">{adminVikiPasswordSummary}</p>
                            )}

                            {adminVikiPasswordCandidates.length === 0 ? (
                                <div className="rounded-2xl border border-dashed border-indigo-200 bg-indigo-50/50 p-4 text-[11px] font-black uppercase text-indigo-300">
                                    Nenhuma credencial Viki elegivel encontrada.
                                </div>
                            ) : (
                                <div className="space-y-2 max-h-60 overflow-y-auto pr-1">
                                    {adminVikiPasswordCandidates.map((credential) => (
                                        <label
                                            key={`password-select-${credential.id}`}
                                            className={`flex items-start gap-3 rounded-2xl border px-3 py-3 cursor-pointer transition-all ${adminVikiPasswordSelection[credential.id] ? 'border-indigo-300 bg-indigo-50/70' : 'border-gray-200 bg-white dark:bg-slate-900'}`}
                                        >
                                            <input
                                                type="checkbox"
                                                checked={!!adminVikiPasswordSelection[credential.id]}
                                                onChange={() => handleToggleAdminVikiPasswordCredential(credential.id)}
                                                disabled={isAdminVikiPasswordProcessing}
                                                className="mt-0.5 w-4 h-4 accent-indigo-600"
                                            />
                                            <div className="min-w-0 flex-1">
                                                <div className="flex flex-wrap items-center gap-2">
                                                    <span className="text-sm font-black text-gray-900 dark:text-white break-all">{credential.email}</span>
                                                    <span className="text-[9px] font-black uppercase px-2 py-1 rounded-lg bg-indigo-100 text-indigo-600">{credential.service}</span>
                                                </div>
                                                <p className="text-[11px] font-bold text-gray-500 mt-1">Senha atual cadastrada: <span className="font-mono text-indigo-600">{credential.password}</span></p>
                                            </div>
                                        </label>
                                    ))}
                                </div>
                            )}

                            {adminVikiPasswordJobs.length > 0 && (
                                <div className="space-y-3 pt-2">
                                    <p className="text-[10px] font-black uppercase tracking-widest text-indigo-400">Etapas detalhadas da automacao</p>
                                    {adminVikiPasswordJobs.map((job) => {
                                        const runningStep = job.steps.find((step) => step.status === 'running') || null;
                                        const failedStep = [...job.steps].reverse().find((step) => step.status === 'failed') || null;
                                        const pendingStep = job.steps.find((step) => step.status === 'pending') || null;
                                        const lastSuccessStep = [...job.steps].reverse().find((step) => step.status === 'success') || null;
                                        const currentStep = runningStep || failedStep || pendingStep || lastSuccessStep;
                                        const badge = getVikiPasswordExecutionBadge(job.executionStatus);

                                        return (
                                            <div key={`password-job-${job.credentialId}`} className="rounded-2xl border border-indigo-100 bg-indigo-50/30 p-4 space-y-3">
                                                <div className="flex flex-wrap items-start justify-between gap-2">
                                                    <div>
                                                        <p className="font-black text-gray-900 text-sm break-all">{job.credentialEmail}</p>
                                                        <p className="text-[10px] font-bold uppercase text-indigo-400">{job.serviceName}</p>
                                                    </div>
                                                    <span className={`px-2.5 py-1 rounded-lg text-[10px] font-black uppercase ${badge.className}`}>{badge.label}</span>
                                                </div>

                                                {job.message && (
                                                    <p className={`text-xs font-bold rounded-lg px-3 py-2 border ${job.executionStatus === 'failed' ? 'bg-red-50 border-red-100 text-red-700' : job.executionStatus === 'success' ? 'bg-emerald-50 border-emerald-100 text-emerald-700' : 'bg-blue-50 border-blue-100 text-blue-700'}`}>
                                                        {job.message}
                                                    </p>
                                                )}

                                                <div className="flex flex-wrap gap-2 text-[9px] font-black uppercase text-gray-500">
                                                    {job.requestId && (
                                                        <span className="px-2 py-1 rounded-md bg-gray-100 text-gray-600">Request: {job.requestId}</span>
                                                    )}
                                                    <span className={`px-2 py-1 rounded-md ${job.dbUpdated ? 'bg-emerald-100 text-emerald-700' : 'bg-amber-100 text-amber-700'}`}>
                                                        {job.dbUpdated ? 'Painel atualizado' : 'Painel pendente'}
                                                    </span>
                                                    <span className="px-2 py-1 rounded-md bg-gray-100 text-gray-600">Inicio: {new Date(job.startedAt).toLocaleString()}</span>
                                                    {job.finishedAt && (
                                                        <span className="px-2 py-1 rounded-md bg-gray-100 text-gray-600">Fim: {new Date(job.finishedAt).toLocaleString()}</span>
                                                    )}
                                                </div>

                                                {currentStep && (
                                                    <div className="bg-white border border-indigo-100 rounded-xl p-3">
                                                        <div className="flex items-center justify-between gap-2">
                                                            <p className="text-[11px] font-bold text-gray-700">{getFriendlyPasswordStepLabel(currentStep)}</p>
                                                            <span className={`px-2 py-1 rounded-md text-[9px] font-black uppercase ${getVikiStepBadge(currentStep.status).className}`}>
                                                                {getVikiStepBadge(currentStep.status).label}
                                                            </span>
                                                        </div>
                                                        {currentStep.details && (
                                                            <p className="text-[11px] font-semibold text-gray-500 mt-1">{currentStep.details}</p>
                                                        )}
                                                    </div>
                                                )}

                                                {job.steps.length > 0 && (
                                                    <div className="space-y-2">
                                                        {job.steps.map((step) => (
                                                            <div key={`${job.credentialId}-${step.key}`} className="bg-white rounded-xl border border-gray-100 px-3 py-2">
                                                                <div className="flex items-center justify-between gap-2">
                                                                    <p className="text-[11px] font-bold text-gray-700">{getFriendlyPasswordStepLabel(step)}</p>
                                                                    <span className={`px-2 py-1 rounded-md text-[9px] font-black uppercase ${getVikiStepBadge(step.status).className}`}>
                                                                        {getVikiStepBadge(step.status).label}
                                                                    </span>
                                                                </div>
                                                                {step.details && (
                                                                    <p className="text-[10px] font-semibold text-gray-500 mt-1">{step.details}</p>
                                                                )}
                                                                {step.updatedAt && (
                                                                    <p className="text-[9px] font-bold text-gray-400 mt-1">{new Date(step.updatedAt).toLocaleString()}</p>
                                                                )}
                                                            </div>
                                                        ))}
                                                    </div>
                                                )}
                                            </div>
                                        );
                                    })}
                                </div>
                            )}
                            </>
                            )}
                        </div>
                        <KocowaSignupAutomationCard onCredentialsChanged={loadData} />
                        <IqiyiSignupAutomationCard onCredentialsChanged={loadData} />
                        <div className="space-y-8">
                            {Object.entries(groupedCredentials).map(([serviceName, creds]) => (
                                <div key={serviceName} className="space-y-4">
                                    <div className="flex flex-wrap items-center justify-between gap-3 px-2">
                                        <h4 className="text-xs font-black text-indigo-400 uppercase tracking-widest">{serviceName}</h4>
                                        <div className="flex flex-wrap items-center gap-2">
                                            {serviceName.toLowerCase().includes('viki') && (
                                                <button
                                                    type="button"
                                                    disabled={vikiBatchSyncState.loading}
                                                    onClick={() => handleSyncAllVikiBillingHistory(creds as AppCredential[])}
                                                    className="px-3 py-1.5 rounded-xl bg-teal-50 hover:bg-teal-100 text-teal-700 text-[10px] font-black uppercase transition-all shadow-sm flex items-center gap-1.5 border border-teal-200 disabled:opacity-50"
                                                    title="Entra em cada conta Viki (#billing-history), pega o último pagamento Pago e calcula +37d (atualização no 38º dia)"
                                                >
                                                    {vikiBatchSyncState.loading ? <Loader2 size={12} className="animate-spin" /> : <RefreshCw size={12} />}
                                                    {vikiBatchSyncState.loading ? 'Sincronizando...' : 'Sincronizar Pagamentos (#billing)'}
                                                </button>
                                            )}
                                            <button
                                                onClick={async () => {
                                                    if (!confirm(`Deseja distribuir os clientes de ${serviceName} que ainda não possuem credencial vinculada por igual entre as contas disponíveis?`)) return;
                                                    setLoading(true);
                                                    const res = await distributeUnassignedClients(serviceName, clients, false);
                                                    alert(`✅ Distribuição concluída! ${res.assignedCount} clientes vinculados.${res.errors > 0 ? ` (${res.errors} erros)` : ''}`);
                                                    await loadData();
                                                    setLoading(false);
                                                }}
                                                className="px-3 py-1.5 rounded-xl bg-indigo-50 hover:bg-indigo-100 text-indigo-700 text-[10px] font-black uppercase transition-all shadow-sm flex items-center gap-1.5"
                                                title="Distribui clientes sem vínculo por igual com restos aleatórios"
                                            >
                                                <UsersRound size={12} /> Distribuir por Igual
                                            </button>
                                            <button
                                                onClick={async () => {
                                                    if (!confirm(`⚠️ ATENÇÃO: Deseja REDISTRIBUIR TODOS os clientes de ${serviceName} por igual entre todas as credenciais ativas? Isso vai refazer o vínculo de todos os clientes deste serviço.`)) return;
                                                    setLoading(true);
                                                    const res = await distributeUnassignedClients(serviceName, clients, true);
                                                    alert(`✅ Rebalanceamento concluído! ${res.assignedCount} clientes distribuídos por igual.${res.errors > 0 ? ` (${res.errors} erros)` : ''}`);
                                                    await loadData();
                                                    setLoading(false);
                                                }}
                                                className="p-1.5 rounded-xl bg-gray-100 hover:bg-amber-100 text-gray-500 hover:text-amber-800 text-[10px] font-black uppercase transition-all shadow-sm"
                                                title="Redistribui todos os clientes deste serviço por igual"
                                            >
                                                <RotateCw size={12} />
                                            </button>
                                        </div>
                                    </div>
                                    {serviceName.toLowerCase().includes('viki') && (vikiBatchSyncState.message || vikiBatchSyncState.error) && (
                                        <div className={`mx-2 px-3 py-2 rounded-xl text-[11px] font-bold border ${vikiBatchSyncState.error ? 'bg-amber-50 border-amber-200 text-amber-800' : 'bg-teal-50 border-teal-200 text-teal-800'}`}>
                                            {vikiBatchSyncState.error || vikiBatchSyncState.message}
                                        </div>
                                    )}
                                    <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
                                        {(creds as AppCredential[]).map(c => {
                                            const details = credentialClientDetails[c.id];
                                            const entries = details?.entries || [];
                                            const exitedEntries = details?.exitedEntries || [];
                                            const credPublishedMs = safeDateMs(c.publishedAt);
                                            const activeCount = entries.filter(entry => entry.isActive).length;
                                            const expiredStillWithPasswordCount = entries.filter(entry => !entry.isActive && entry.expiryDate.getTime() >= credPublishedMs).length;
                                            const linkedWithAccessIds = new Set(
                                                entries
                                                    .filter(entry => entry.isActive || entry.expiryDate.getTime() >= credPublishedMs)
                                                    .map(entry => entry.clientId)
                                            );
                                            const exitedNotReturnedCount = exitedEntries.filter(entry => !linkedWithAccessIds.has(entry.clientId)).length;
                                            const formerCount = expiredStillWithPasswordCount + exitedNotReturnedCount;
                                            const count = activeCount + formerCount;
                                            const health = getCredentialHealth(c.service, c.publishedAt, count);
                                            const isExpanded = !!expandedCreds[c.id];
                                            const hasExpired = details?.hasExpired;
                                            const expiredClient = details?.expiredClient;
                                            const exitedExpiredAlert = exitedEntries.find(entry => {
                                                if (!entry.expiredAt) return false;
                                                return getDaysRemaining(new Date(entry.expiredAt)) < 0;
                                            });
                                            const exitedExpiredDays = exitedExpiredAlert?.expiredAt
                                                ? Math.max(1, Math.abs(getDaysRemaining(new Date(exitedExpiredAlert.expiredAt))))
                                                : 0;
                                            const currentExpiredDays = expiredClient
                                                ? Math.max(1, Math.abs(expiredClient.daysLeft))
                                                : 0;
                                            const sortedEntries = [...entries].sort((a, b) => new Date(b.startDate).getTime() - new Date(a.startDate).getTime());
                                            return (
                                                <div key={c.id} className="bg-white dark:bg-slate-900 p-6 rounded-3xl shadow-sm border border-indigo-50 dark:border-slate-800">
                                                    <div className="flex justify-between items-center mb-4">
                                                        <div className={`px-3 py-1.5 rounded-xl text-[10px] font-black uppercase border ${health.color}`}>{health.label}</div>
                                                        <div className="flex gap-2 items-center">
                                                            <button onClick={() => setExpandedCreds(prev => ({ ...prev, [c.id]: !prev[c.id] }))} className="text-indigo-400 hover:text-indigo-600 p-1.5 rounded-lg bg-indigo-50/60">
                                                                <ChevronRight size={18} className={`transition-transform ${isExpanded ? 'rotate-90' : ''}`} />
                                                            </button>
                                                            <button onClick={() => { setCredForm(c); setCredModalOpen(true); }} className="text-gray-400 hover:text-indigo-600"><Edit2 size={18} /></button>
                                                            <button onClick={async () => { if (confirm("Excluir conta?")) { await deleteCredential(c.id); loadData(); } }} className="text-gray-300 hover:text-red-500"><Trash2 size={18} /></button>
                                                        </div>
                                                    </div>
                                                    {exitedExpiredAlert ? (
                                                        <div className="mb-4 bg-red-50 dark:bg-red-900/20 text-red-700 dark:text-red-200 rounded-2xl p-3 text-[10px] font-black uppercase flex items-center gap-2 border border-red-100">
                                                            <AlertTriangle size={14} />
                                                            <span>Cliente que saiu desta credencial: {exitedExpiredAlert.name} - plano vencido ha {exitedExpiredDays} dias</span>
                                                        </div>
                                                    ) : hasExpired && expiredClient ? (
                                                        <div className="mb-4 bg-red-50 dark:bg-red-900/20 text-red-700 dark:text-red-200 rounded-2xl p-3 text-[10px] font-black uppercase flex items-center gap-2 border border-red-100">
                                                            <AlertTriangle size={14} />
                                                            <span>Cliente vencido nesta credencial: {expiredClient.name} - plano vencido ha {currentExpiredDays} dias</span>
                                                        </div>
                                                    ) : null}
                                                    {formerCount > 0 && (
                                                        <div className="mb-4 bg-amber-50 dark:bg-amber-900/20 text-amber-800 dark:text-amber-200 rounded-2xl p-3 text-[10px] font-black uppercase flex items-center justify-between gap-2 border border-amber-200 dark:border-amber-800/50">
                                                            <span className="flex items-center gap-2">
                                                                <AlertTriangle size={14} />
                                                                <span>{formerCount} {formerCount === 1 ? 'cliente já saiu' : 'clientes já saíram'} desta conta (ainda com a senha)</span>
                                                            </span>
                                                            <span className="text-[9px] bg-amber-200/70 dark:bg-amber-800/60 px-2 py-0.5 rounded-lg">Trocar senha</span>
                                                        </div>
                                                    )}
                                                    <p className="font-bold text-lg text-gray-800 dark:text-white break-all">{c.email}</p>
                                                    <p className="font-mono text-sm text-indigo-400 dark:text-indigo-300 mt-1 bg-indigo-50/50 dark:bg-indigo-900/30 p-2 rounded-lg inline-block">{c.password}</p>
                                                    {c.service.toLowerCase().includes('viki') && (() => {
                                                        const subCheck = vikiSubCheckById[c.id];
                                                        const payUpdate = vikiPayUpdateById[c.id];
                                                        const billingSync = vikiBillingSyncById[c.id];
                                                        return (
                                                            <div className="mt-3 space-y-2">
                                                                <div className="flex flex-wrap items-center gap-2">
                                                                    <button
                                                                        type="button"
                                                                        disabled={Boolean(subCheck?.loading)}
                                                                        onClick={() => handleCheckVikiSubscription(c)}
                                                                        className="px-3 py-1.5 rounded-xl bg-indigo-50 hover:bg-indigo-100 dark:bg-indigo-900/40 text-indigo-700 dark:text-indigo-300 text-[10px] font-black uppercase flex items-center gap-1.5 border border-indigo-200 dark:border-indigo-800 disabled:opacity-50 transition-all"
                                                                    >
                                                                        {subCheck?.loading ? <Loader2 size={12} className="animate-spin" /> : <ShieldCheck size={12} />}
                                                                        {subCheck?.loading ? 'Verificando...' : 'Verificar Assinatura'}
                                                                    </button>
                                                                    <button
                                                                        type="button"
                                                                        disabled={Boolean(payUpdate?.loading)}
                                                                        onClick={() => handleOpenVikiPaymentUpdate(c)}
                                                                        className="px-3 py-1.5 rounded-xl bg-purple-600 hover:bg-purple-700 text-white text-[10px] font-black uppercase flex items-center gap-1.5 shadow-sm disabled:opacity-50 transition-all"
                                                                    >
                                                                        {payUpdate?.loading ? <Loader2 size={12} className="animate-spin" /> : <CreditCard size={12} />}
                                                                        {payUpdate?.loading ? 'Abrindo...' : 'Atualizar Pagamento'}
                                                                    </button>
                                                                    <button
                                                                        type="button"
                                                                        disabled={Boolean(billingSync?.loading)}
                                                                        onClick={() => handleSyncVikiBillingHistory(c)}
                                                                        className="px-3 py-1.5 rounded-xl bg-teal-50 hover:bg-teal-100 dark:bg-teal-900/30 text-teal-700 dark:text-teal-300 text-[10px] font-black uppercase flex items-center gap-1.5 border border-teal-200 dark:border-teal-800 disabled:opacity-50 transition-all"
                                                                        title="Lê #billing-history desta conta e ajusta início/vencimento para último pagamento + 37 dias (38º dia)"
                                                                    >
                                                                        {billingSync?.loading ? <Loader2 size={12} className="animate-spin" /> : <RefreshCw size={12} />}
                                                                        {billingSync?.loading ? 'Lendo histórico...' : 'Sincronizar Histórico'}
                                                                    </button>
                                                                    {subCheck && !subCheck.loading && (
                                                                        subCheck.error ? (
                                                                            <span className="px-2.5 py-1 rounded-xl bg-amber-50 text-amber-700 border border-amber-200 text-[10px] font-black">
                                                                                ⚠️ {subCheck.error}
                                                                            </span>
                                                                        ) : subCheck.active ? (
                                                                            <span className="px-2.5 py-1 rounded-xl bg-emerald-50 text-emerald-700 border border-emerald-200 text-[10px] font-black">
                                                                                ✅ Ativo {subCheck.planText ? `(${subCheck.planText})` : ''}
                                                                            </span>
                                                                        ) : (
                                                                            <span className="px-2.5 py-1 rounded-xl bg-red-50 text-red-700 border border-red-200 text-[10px] font-black">
                                                                                ❌ Inativo (sem plano atual)
                                                                            </span>
                                                                        )
                                                                    )}
                                                                </div>
                                                                {billingSync && !billingSync.loading && (billingSync.message || billingSync.error) && (
                                                                    <div className={`rounded-2xl px-3 py-2 border text-[11px] font-semibold ${billingSync.error || billingSync.hasPaymentErrorBanner ? 'bg-amber-50 border-amber-200 text-amber-800' : 'bg-teal-50 border-teal-200 text-teal-800'}`}>
                                                                        {billingSync.error || billingSync.message}
                                                                    </div>
                                                                )}
                                                                {payUpdate && (
                                                                    <div className={`rounded-2xl p-3 border text-[11px] space-y-2 ${payUpdate.status === 'updated_and_renewed' ? 'bg-emerald-50 border-emerald-200 text-emerald-800' : payUpdate.error ? 'bg-amber-50 border-amber-200 text-amber-800' : 'bg-purple-50/70 border-purple-200 text-purple-900 dark:bg-slate-800/70 dark:border-slate-700 dark:text-purple-200'}`}>
                                                                        <p className="font-bold">
                                                                            {payUpdate.error || payUpdate.message}
                                                                        </p>
                                                                        {payUpdate.planText && (
                                                                            <p className="text-[10px] font-semibold opacity-90">{payUpdate.planText}</p>
                                                                        )}
                                                                        {payUpdate.status !== 'updated_and_renewed' && payUpdate.sessionId && (
                                                                            <div className="flex flex-wrap items-center gap-2">
                                                                                {payUpdate.portalUrl && (
                                                                                    <a
                                                                                        href={payUpdate.portalUrl}
                                                                                        target="_blank"
                                                                                        rel="noreferrer"
                                                                                        className="px-2.5 py-1.5 rounded-lg bg-white dark:bg-slate-900 border border-purple-200 dark:border-slate-600 text-[10px] font-black uppercase text-purple-700 dark:text-purple-300 flex items-center gap-1"
                                                                                    >
                                                                                        <ExternalLink size={12} />
                                                                                        Abrir no Celular / Aba
                                                                                    </a>
                                                                                )}
                                                                                <button
                                                                                    type="button"
                                                                                    disabled={payUpdate.loading}
                                                                                    onClick={() => handleVerifyAndRenewVikiPayment(c)}
                                                                                    className="px-2.5 py-1.5 rounded-lg bg-emerald-600 hover:bg-emerald-700 text-white text-[10px] font-black uppercase flex items-center gap-1 disabled:opacity-50"
                                                                                >
                                                                                    <RefreshCw size={12} />
                                                                                    Já atualizei — Verificar e Renovar
                                                                                </button>
                                                                                <button
                                                                                    type="button"
                                                                                    onClick={() => handleCloseVikiPaymentUpdate(c)}
                                                                                    className="px-2.5 py-1.5 rounded-lg bg-gray-100 hover:bg-gray-200 text-gray-700 text-[10px] font-black uppercase"
                                                                                >
                                                                                    Fechar
                                                                                </button>
                                                                            </div>
                                                                        )}
                                                                    </div>
                                                                )}
                                                            </div>
                                                        );
                                                    })()}
                                                    {c.service.toLowerCase().includes('iqiyi') && (() => {
                                                        const iqPay = iqiyiPayById[c.id];
                                                        return (
                                                            <div className="mt-3 space-y-2">
                                                                <div className="flex flex-wrap items-center gap-2">
                                                                    <button
                                                                        type="button"
                                                                        disabled={Boolean(iqPay?.loading)}
                                                                        onClick={() => handleOpenIqiyiVipCheckout(c)}
                                                                        className="px-3 py-1.5 rounded-xl bg-emerald-600 hover:bg-emerald-700 text-white text-[10px] font-black uppercase flex items-center gap-1.5 shadow-sm disabled:opacity-50 transition-all"
                                                                    >
                                                                        {iqPay?.loading ? <Loader2 size={12} className="animate-spin" /> : <CreditCard size={12} />}
                                                                        Abrir Checkout VIP (PC)
                                                                    </button>
                                                                    <a
                                                                        href="https://www.iq.com/brLogin#"
                                                                        target="_blank"
                                                                        rel="noreferrer"
                                                                        className="px-3 py-1.5 rounded-xl bg-white dark:bg-slate-800 border border-emerald-200 dark:border-slate-700 text-[10px] font-black uppercase text-emerald-700 dark:text-emerald-300 flex items-center gap-1.5"
                                                                    >
                                                                        <ExternalLink size={12} />
                                                                        Abrir iQIYI (Celular)
                                                                    </a>
                                                                    <button
                                                                        type="button"
                                                                        disabled={Boolean(iqPay?.loading)}
                                                                        onClick={() => handleVerifyAndRenewIqiyiVip(c)}
                                                                        className="px-3 py-1.5 rounded-xl bg-indigo-50 hover:bg-indigo-100 dark:bg-indigo-900/40 text-indigo-700 dark:text-indigo-300 text-[10px] font-black uppercase flex items-center gap-1.5 border border-indigo-200 dark:border-indigo-800 disabled:opacity-50 transition-all"
                                                                    >
                                                                        <ShieldCheck size={12} />
                                                                        Verificar VIP e Renovar
                                                                    </button>
                                                                </div>
                                                                {iqPay && (
                                                                    <div className={`rounded-2xl p-3 border text-[11px] space-y-1.5 ${iqPay.activated ? 'bg-emerald-50 border-emerald-200 text-emerald-800' : iqPay.error ? 'bg-amber-50 border-amber-200 text-amber-800' : 'bg-teal-50/70 border-teal-200 text-teal-900 dark:bg-slate-800/70 dark:border-slate-700 dark:text-teal-200'}`}>
                                                                        <p className="font-bold">{iqPay.error || iqPay.message}</p>
                                                                        {iqPay.vipText && <p className="text-[10px] font-semibold opacity-90 whitespace-pre-line">{iqPay.vipText}</p>}
                                                                        {iqPay.sessionId && (
                                                                            <button
                                                                                type="button"
                                                                                onClick={() => handleCloseIqiyiVipCheckout(c)}
                                                                                className="px-2.5 py-1 rounded-lg bg-white dark:bg-slate-900 border border-gray-200 dark:border-slate-700 text-[10px] font-black uppercase text-gray-700 dark:text-gray-200"
                                                                            >
                                                                                Fechar navegador
                                                                            </button>
                                                                        )}
                                                                    </div>
                                                                )}
                                                            </div>
                                                        );
                                                    })()}
                                                    <div className="mt-4 pt-3 border-t border-indigo-50 dark:border-slate-800 space-y-2">
                                                        <div className="flex justify-between items-center text-xs font-bold text-gray-400 dark:text-gray-500">
                                                            <span className="flex items-center gap-1.5" title="Data em que o ciclo da conta iniciou">
                                                                <Calendar size={13} /> Início: {new Date(c.publishedAt).toLocaleDateString()}
                                                            </span>
                                                            <span className="flex items-center gap-1.5" title={formerCount > 0 ? `${activeCount} ativos + ${formerCount} que saíram (troque a senha para liberar vagas)` : `${activeCount} ativos`}>
                                                                <Users size={13} /> {count} {count === 1 ? 'pessoa' : 'pessoas'}{formerCount > 0 ? ` (${activeCount} ativos + ${formerCount} saíram)` : ''}
                                                            </span>
                                                        </div>
                                                        <div className="flex justify-between items-center text-xs font-bold">
                                                            <span className={`flex items-center gap-1.5 ${health.daysRemaining < 0 ? 'text-red-500' : health.daysRemaining <= 5 ? 'text-amber-500' : 'text-emerald-600 dark:text-emerald-400'}`}>
                                                                <Clock size={13} />
                                                                <span>Vence: {health.expiryDate?.toLocaleDateString()} ({health.daysRemaining >= 0 ? `${health.daysRemaining}d restantes` : `vencida há ${Math.abs(health.daysRemaining)}d`})</span>
                                                            </span>
                                                            {getAccountCost(c.service) > 0 && (
                                                                <span className="text-[10px] font-black uppercase text-indigo-600 dark:text-indigo-300 bg-indigo-50 dark:bg-indigo-900/40 px-2 py-0.5 rounded-lg" title={`Custo por ciclo: R$ ${formatCurrency(getAccountCost(c.service))}`}>
                                                                    R$ {formatCurrency(getAccountCost(c.service))}
                                                                </span>
                                                            )}
                                                        </div>
                                                    </div>
                                                    {isExpanded && (
                                                        <div className="mt-4 bg-indigo-50/60 dark:bg-slate-800/60 rounded-2xl p-4 border border-indigo-100">
                                                            <div className="flex justify-between items-center mb-3">
                                                                <span className="text-[10px] font-black uppercase text-indigo-400">Clientes conectados</span>
                                                                <span className="text-[10px] font-black uppercase text-indigo-600">{entries.length} clientes</span>
                                                            </div>
                                                            <div className="space-y-3">
                                                                {sortedEntries.length === 0 ? (
                                                                    <div className="text-[10px] font-black uppercase text-indigo-300">Nenhum cliente conectado</div>
                                                                ) : (
                                                                    sortedEntries.map((entry, idx) => (
                                                                        <div key={`${entry.clientId}-${idx}`} className="bg-white/80 dark:bg-slate-900/70 rounded-xl p-3 border border-indigo-100 flex flex-col gap-1.5">
                                                                            <div className="flex justify-between items-center">
                                                                                <div className="text-xs font-black text-gray-900 dark:text-white">{entry.name}</div>
                                                                                <div className={`text-[9px] font-black uppercase px-2 py-0.5 rounded-lg border ${!entry.isActive ? 'bg-red-50 text-red-600 border-red-100' : entry.daysLeft < 0 ? 'bg-amber-50 text-amber-700 border-amber-100' : 'bg-emerald-50 text-emerald-700 border-emerald-100'}`}>
                                                                                    {!entry.isActive ? 'Inativa' : entry.daysLeft < 0 ? 'Tolerancia' : 'Ativa'}
                                                                                </div>
                                                                            </div>
                                                                            <div className="text-[10px] font-bold text-indigo-400 flex items-center gap-1.5"><Phone size={12} /> {entry.phoneNumber}</div>
                                                                            <div className="grid grid-cols-1 sm:grid-cols-3 gap-2 text-[9px] font-black uppercase text-indigo-400">
                                                                                <div className="flex items-center gap-1.5"><Calendar size={12} /> Enviada: {formatDate(entry.startDate)}</div>
                                                                                <div className="flex items-center gap-1.5"><Clock size={12} /> Vence: {entry.expiryDate.toLocaleDateString()}</div>
                                                                                <div className="flex items-center gap-1.5"><Users size={12} /> {entry.reason}</div>
                                                                            </div>
                                                                        </div>
                                                                    ))
                                                                )}
                                                            </div>
                                                            {exitedEntries.length > 0 && (
                                                                <div className="mt-4 pt-3 border-t border-indigo-100 space-y-2">
                                                                    <div className="flex justify-between items-center">
                                                                        <span className="text-[10px] font-black uppercase text-red-400">Saidas desta credencial</span>
                                                                        <span className="text-[10px] font-black uppercase text-red-500">{exitedEntries.length} registros</span>
                                                                    </div>
                                                                    <div className="space-y-2">
                                                                        {exitedEntries.map((entry, idx) => (
                                                                            <div key={`${entry.eventKey}-${idx}`} className="bg-red-50/70 rounded-xl p-3 border border-red-100 flex flex-col gap-1.5">
                                                                                <div className="flex justify-between items-center">
                                                                                    <div className="text-xs font-black text-gray-900 dark:text-white">{entry.name}</div>
                                                                                    <div className="text-[9px] font-black uppercase px-2 py-0.5 rounded-lg border bg-red-50 text-red-600 border-red-200">Saiu</div>
                                                                                </div>
                                                                                <div className="text-[10px] font-bold text-red-400 flex items-center gap-1.5"><Phone size={12} /> {entry.phoneNumber}</div>
                                                                                <div className="grid grid-cols-1 sm:grid-cols-3 gap-2 text-[9px] font-black uppercase text-red-400">
                                                                                    <div className="flex items-center gap-1.5"><Clock size={12} /> Saiu: {new Date(entry.leftAt).toLocaleString()}</div>
                                                                                    <div className="flex items-center gap-1.5"><Users size={12} /> {entry.serviceName}</div>
                                                                                    <div className="flex items-center gap-1.5">
                                                                                        <AlertTriangle size={12} />
                                                                                        {entry.expiredAt && getDaysRemaining(new Date(entry.expiredAt)) < 0
                                                                                            ? `Plano vencido ha ${Math.max(1, Math.abs(getDaysRemaining(new Date(entry.expiredAt))))} dias`
                                                                                            : entry.reason}
                                                                                    </div>
                                                                                </div>
                                                                            </div>
                                                                        ))}
                                                                    </div>
                                                                </div>
                                                            )}
                                                        </div>
                                                    )}
                                                </div>
                                            );
                                        })}
                                    </div>
                                </div>
                            ))}
                        </div>
                    </div>
                )}

                {activeTab === 'danger' && (
                    <div className="flex flex-col items-center justify-center min-h-[50vh] space-y-10 animate-fade-in text-center px-6">
                        <div className="bg-red-50 dark:bg-red-900/20 p-10 rounded-full animate-pulse"><Shield className="w-16 h-16 text-red-500" /></div>
                        <div className="w-full max-w-sm space-y-4 pb-32">
                            <h2 className="text-2xl font-black text-red-600">Zona de Segurança</h2>

                            {/* Senha de Acesso Admin */}
                            <div className="bg-white dark:bg-slate-800 p-6 rounded-3xl space-y-3 text-left border border-indigo-100 dark:border-slate-700 shadow-sm">
                                <p className="text-xs font-black uppercase text-indigo-600 tracking-widest">Acesso Administrativo</p>
                                <p className="text-xs text-gray-500 dark:text-gray-400">Altere a senha usada para entrar no Painel Admin (usuário <span className="font-mono font-bold">admin</span>).</p>
                                <button
                                    type="button"
                                    onClick={openAdminPassModal}
                                    className="w-full bg-indigo-600 hover:bg-indigo-700 text-white font-black py-3 rounded-2xl text-xs uppercase shadow-md transition-all flex items-center justify-center gap-2"
                                >
                                    <Key size={15} />
                                    Trocar Senha do Painel Admin
                                </button>
                                <button
                                    type="button"
                                    onClick={async () => {
                                        if (!confirm('Desconectar TODOS os dispositivos e navegadores do Painel Admin agora?')) return;
                                        await rotateAdminSessionVersion();
                                        localStorage.removeItem(ADMIN_SESSION_TOKEN_KEY);
                                        sessionStorage.removeItem(ADMIN_SESSION_TOKEN_KEY);
                                        alert('✅ Todos os aparelhos foram desconectados! Entre novamente com a senha atual.');
                                        onLogout();
                                    }}
                                    className="w-full bg-red-600 hover:bg-red-700 text-white font-black py-3 rounded-2xl text-xs uppercase shadow-md transition-all flex items-center justify-center gap-2"
                                >
                                    <LogOut size={15} />
                                    Desconectar Todos os Aparelhos
                                </button>
                            </div>

                            {/* Demo Credential Update Section */}
                            <div className="bg-indigo-50 dark:bg-slate-800 p-6 rounded-3xl space-y-4 text-left border border-indigo-100">
                                <p className="text-xs font-black uppercase text-indigo-600 tracking-widest">Credenciais Demo (6789)</p>

                                {/* Update All Button */}
                                <button
                                    onClick={async () => {
                                        // Generate unique fictitious credentials for all services with current timestamp
                                        const timestamp = Date.now();
                                        const publishedAt = new Date().toISOString();
                                        const newCreds: Record<string, { email: string, password: string, publishedAt: string }> = {};
                                        SERVICES.forEach((service, idx) => {
                                            const suffix = (timestamp + idx).toString(36).slice(-6).toUpperCase();
                                            newCreds[service.toLowerCase()] = {
                                                email: `demo.${service.toLowerCase().replace(/[^a-z]/g, '')}${suffix}@eudorama.com`,
                                                password: `PASS-${suffix}-DEMO`,
                                                publishedAt
                                            };
                                        });
                                        // Save to Supabase (shared across all browsers)
                                        await updateHistorySetting('demo_credentials_map', JSON.stringify(newCreds));
                                        // TRIGGER REALTIME: Force update the clients table for demo user to ensure listeners fire
                                        await supabase.from('clients').update({ last_active: new Date().toISOString() }).eq('phone_number', '6789');
                                        alert('✅ Todas as credenciais demo foram atualizadas no banco! A notificação aparecerá para a conta demo.');
                                    }}
                                    className="w-full bg-indigo-600 text-white font-black py-3 rounded-2xl text-xs uppercase shadow-md hover:bg-indigo-700 transition-all"
                                >
                                    🔄 Gerar Novos Fictícios (Todas)
                                </button>

                                {/* Per-Service Selectors */}
                                <div className="space-y-3 max-h-60 overflow-y-auto pr-2">
                                    {SERVICES.map(service => {
                                        const serviceCreds = credentials.filter(c => c.service.toLowerCase().includes(service.toLowerCase()));

                                        return (
                                            <div key={service} className="flex items-center gap-2 bg-white dark:bg-slate-900 p-3 rounded-xl border border-indigo-50">
                                                <span className="text-xs font-black text-indigo-600 uppercase w-20 truncate">{service}</span>
                                                <select
                                                    className="flex-1 bg-gray-50 dark:bg-slate-800 p-2 rounded-lg text-xs font-bold outline-none border border-indigo-50"
                                                    defaultValue=""
                                                    onChange={async (e) => {
                                                        const selectedId = e.target.value;
                                                        if (!selectedId) return;

                                                        // Fetch current map from Supabase
                                                        let storedMapCurrent: Record<string, any> = {};
                                                        try {
                                                            const settings = await getHistorySettings();
                                                            if (settings['demo_credentials_map']) {
                                                                storedMapCurrent = JSON.parse(settings['demo_credentials_map']);
                                                            }
                                                        } catch (e) { }

                                                        if (selectedId === 'fictitious') {
                                                            // Generate unique fictitious for this service with current timestamp
                                                            const suffix = Date.now().toString(36).slice(-6).toUpperCase();
                                                            storedMapCurrent[service.toLowerCase()] = {
                                                                email: `demo.${service.toLowerCase().replace(/[^a-z]/g, '')}${suffix}@eudorama.com`,
                                                                password: `PASS-${suffix}-DEMO`,
                                                                publishedAt: new Date().toISOString()
                                                            };
                                                            await updateHistorySetting('demo_credentials_map', JSON.stringify(storedMapCurrent));
                                                            // TRIGGER REALTIME
                                                            await supabase.from('clients').update({ last_active: new Date().toISOString() }).eq('phone_number', '6789');
                                                            alert(`✅ ${service}: Nova credencial fictícia salva no banco!`);
                                                        } else {
                                                            const cred = credentials.find(c => c.id === selectedId);
                                                            if (cred) {
                                                                storedMapCurrent[service.toLowerCase()] = {
                                                                    email: cred.email,
                                                                    password: cred.password,
                                                                    publishedAt: new Date().toISOString()
                                                                };
                                                                await updateHistorySetting('demo_credentials_map', JSON.stringify(storedMapCurrent));
                                                                // TRIGGER REALTIME
                                                                await supabase.from('clients').update({ last_active: new Date().toISOString() }).eq('phone_number', '6789');
                                                                alert(`✅ ${service}: Credencial real salva - ${cred.email}`);
                                                            }
                                                        }
                                                    }}
                                                >
                                                    <option value="">-- Selecionar --</option>
                                                    <option value="fictitious">🎲 Gerar Novo Fictício</option>
                                                    {serviceCreds.map(c => (
                                                        <option key={c.id} value={c.id}>📧 {c.email}</option>
                                                    ))}
                                                </select>
                                            </div>
                                        );
                                    })}
                                </div>
                                <p className="text-[10px] text-gray-400 font-bold">As credenciais são salvas no banco de dados e compartilhadas entre todos os navegadores.</p>
                            </div>

                            <button onClick={async () => { if (confirm("Deseja resetar todas as senhas de clientes?")) await resetAllClientPasswords(); loadData(); }} className="w-full bg-white dark:bg-slate-900 border-2 border-red-100 text-red-500 font-black py-5 rounded-2xl text-sm uppercase shadow-sm">Resetar Senhas Clientes</button>
                            <button onClick={async () => { if (prompt("DIGITE 1202 PARA LIMPAR") === "1202") await hardDeleteAllClients(); loadData(); }} className="w-full bg-red-600 text-white font-black py-5 rounded-2xl shadow-xl text-sm uppercase">Limpar Histórico e Contas</button>
                            <p className="text-[10px] font-bold text-gray-400 uppercase mt-4">Nota: Clientes nunca são excluídos permanentemente para preservar o histórico.</p>
                        </div>
                    </div>
                )}

                {activeTab === 'history' && (
                    <div className="space-y-6 animate-fade-in pb-32">
                        <div className="bg-white dark:bg-slate-900 p-8 rounded-[2.5rem] shadow-sm border border-indigo-100 dark:border-slate-800 space-y-6">
                            <div className="flex flex-col md:flex-row justify-between items-center gap-4">
                                <div className="flex items-center gap-3">
                                    <div className="p-3 bg-indigo-50 text-indigo-600 rounded-2xl"><History size={24} /></div>
                                    <div>
                                        <h2 className="text-2xl font-black text-gray-900 dark:text-white">Histórico de Atividades</h2>
                                        <p className="text-sm text-indigo-400 font-bold uppercase tracking-widest">Logs de alterações e auditoria</p>
                                    </div>
                                </div>
                                <div className="flex items-center gap-3">
                                    <div className="flex items-center gap-2 bg-indigo-50 dark:bg-slate-800 p-2 rounded-xl">
                                        <span className="text-[10px] font-black uppercase text-indigo-400 pl-2">Retenção:</span>
                                        <select
                                            value={retentionDays}
                                            onChange={(e) => handleSaveRetention(e.target.value)}
                                            className="bg-white dark:bg-slate-900 text-indigo-600 font-bold text-xs p-2 rounded-lg outline-none border border-indigo-100"
                                        >
                                            <option value="3">3 Dias</option>
                                            <option value="7">7 Dias</option>
                                            <option value="15">15 Dias</option>
                                            <option value="30">30 Dias</option>
                                        </select>
                                    </div>
                                    <button onClick={handleClearHistory} className="bg-red-50 text-red-500 hover:bg-red-500 hover:text-white px-5 py-3 rounded-xl text-xs font-black uppercase flex items-center gap-2 transition-all shadow-sm border border-red-100">
                                        <Trash2 size={16} /> Limpar Tudo
                                    </button>
                                </div>
                            </div>
                        </div>

                        {historyLoading ? (
                            <div className="text-center py-20"><Loader2 className="w-10 h-10 text-indigo-600 animate-spin mx-auto" /></div>
                        ) : (() => {
                            const visibleHistoryLogs = historyLogs.filter((log) => {
                                const action = String(log.action || '');
                                const details = String(log.details || '').toLowerCase();
                                const isMultiMonth =
                                    /\b(90|180|360|365)\s*dias\b/.test(details) ||
                                    details.includes('trimestral') ||
                                    details.includes('semestral') ||
                                    details.includes('anual');
                                if (isMultiMonth && (action.includes('Assinatura') || action.includes('Novo Cliente') || action.includes('Pagamento'))) {
                                    return false;
                                }
                                return true;
                            });
                            if (visibleHistoryLogs.length === 0) {
                                return (
                                    <div className="text-center py-20 bg-white/50 rounded-3xl border border-dashed border-indigo-200">
                                        <History className="mx-auto w-16 h-16 text-indigo-200 mb-4" />
                                        <p className="text-indigo-400 font-black uppercase tracking-tighter">Nenhum registro encontrado</p>
                                    </div>
                                );
                            }
                            return (
                                <div className="space-y-4">
                                    {visibleHistoryLogs.map(log => (
                                    <div key={log.id} className="bg-white dark:bg-slate-900 p-6 rounded-[2rem] border border-gray-100 dark:border-slate-800 shadow-sm flex flex-col md:flex-row justify-between items-start md:items-center gap-4 hover:border-indigo-200 transition-colors">
                                        <div className="flex items-start gap-4">
                                            <div className="p-3 bg-indigo-50 dark:bg-slate-800 rounded-2xl text-indigo-600">
                                                {log.action.includes('Remov') || log.action.includes('Delet') ? <Trash2 size={20} /> :
                                                    log.action.includes('Novo') || log.action.includes('Adiciona') ? <Plus size={20} /> :
                                                        log.action.includes('Modific') || log.action.includes('Atualiza') ? <Edit2 size={20} /> : <History size={20} />}
                                            </div>
                                            <div>
                                                <h4 className="font-black text-gray-900 dark:text-white text-lg">{log.action}</h4>
                                                <p className="text-sm font-medium text-gray-500 dark:text-gray-400 mt-1">{log.details.replace(/^"|"$/g, '')}</p>
                                            </div>
                                        </div>
                                        <div className="text-right min-w-fit">
                                            <span className="text-[10px] font-black uppercase text-indigo-300 bg-indigo-50 dark:bg-slate-800 px-3 py-1.5 rounded-lg flex items-center gap-1.5">
                                                <Clock size={12} /> {new Date(log.created_at).toLocaleString()}
                                            </span>
                                        </div>
                                    </div>
                                ))}
                                </div>
                            );
                        })()}
                    </div>
                )}

                {activeTab === 'charge_whatsapp' && (
                    <ChargeWhatsappAutomationPanel
                        clients={clients}
                        onClientUpdated={(updated) => {
                            setClients(prev => prev.map(c => c.id === updated.id ? updated : c));
                        }}
                    />
                )}

            </main>

            {showAdminPassModal && (
                <div className="fixed inset-0 z-[115] flex items-center justify-center p-4 bg-black/60 backdrop-blur-sm animate-fade-in">
                    <div className="bg-white dark:bg-slate-900 w-full max-w-sm rounded-[2rem] p-6 shadow-2xl space-y-4 border border-indigo-100 dark:border-slate-700">
                        <div className="flex items-center justify-between">
                            <div className="flex items-center gap-2.5">
                                <div className="p-2.5 rounded-2xl bg-indigo-50 dark:bg-indigo-900/40 text-indigo-600 dark:text-indigo-300">
                                    <Key size={18} />
                                </div>
                                <div>
                                    <h3 className="text-base font-black text-gray-900 dark:text-white leading-none">Trocar Senha Admin</h3>
                                    <p className="text-[11px] font-bold text-gray-400 mt-1">Login: admin</p>
                                </div>
                            </div>
                            <button
                                type="button"
                                onClick={() => setShowAdminPassModal(false)}
                                className="p-2 hover:bg-gray-100 dark:hover:bg-slate-800 rounded-full transition-colors"
                            >
                                <X size={18} className="text-gray-400" />
                            </button>
                        </div>

                        <form onSubmit={handleChangeAdminAccessPassword} className="space-y-3">
                            <div>
                                <label className="text-[10px] font-black uppercase text-gray-400 ml-1">Senha Atual</label>
                                <input
                                    type="password"
                                    value={adminPassForm.currentPass}
                                    onChange={(e) => setAdminPassForm(prev => ({ ...prev, currentPass: e.target.value }))}
                                    placeholder="Digite a senha atual"
                                    className="w-full mt-1 bg-gray-50 dark:bg-slate-800 border border-gray-200 dark:border-slate-700 rounded-xl px-4 py-2.5 text-sm font-bold text-gray-900 dark:text-white outline-none focus:border-indigo-500"
                                />
                            </div>
                            <div>
                                <label className="text-[10px] font-black uppercase text-gray-400 ml-1">Nova Senha</label>
                                <input
                                    type="password"
                                    value={adminPassForm.newPass}
                                    onChange={(e) => setAdminPassForm(prev => ({ ...prev, newPass: e.target.value }))}
                                    placeholder="Mínimo 4 caracteres"
                                    className="w-full mt-1 bg-gray-50 dark:bg-slate-800 border border-gray-200 dark:border-slate-700 rounded-xl px-4 py-2.5 text-sm font-bold text-gray-900 dark:text-white outline-none focus:border-indigo-500"
                                />
                            </div>
                            <div>
                                <label className="text-[10px] font-black uppercase text-gray-400 ml-1">Confirmar Nova Senha</label>
                                <input
                                    type="password"
                                    value={adminPassForm.confirmPass}
                                    onChange={(e) => setAdminPassForm(prev => ({ ...prev, confirmPass: e.target.value }))}
                                    placeholder="Repita a nova senha"
                                    className="w-full mt-1 bg-gray-50 dark:bg-slate-800 border border-gray-200 dark:border-slate-700 rounded-xl px-4 py-2.5 text-sm font-bold text-gray-900 dark:text-white outline-none focus:border-indigo-500"
                                />
                            </div>

                            {adminPassState.error && (
                                <div className="p-3 rounded-xl bg-red-50 dark:bg-red-900/30 border border-red-200 dark:border-red-800 text-red-700 dark:text-red-300 text-xs font-bold">
                                    {adminPassState.error}
                                </div>
                            )}
                            {adminPassState.success && (
                                <div className="p-3 rounded-xl bg-emerald-50 dark:bg-emerald-900/30 border border-emerald-200 dark:border-emerald-800 text-emerald-700 dark:text-emerald-300 text-xs font-bold">
                                    {adminPassState.success}
                                </div>
                            )}

                            <div className="flex gap-2 pt-2">
                                <button
                                    type="button"
                                    onClick={() => setShowAdminPassModal(false)}
                                    className="flex-1 py-2.5 rounded-xl bg-gray-100 dark:bg-slate-800 text-gray-600 dark:text-gray-300 text-xs font-black uppercase"
                                >
                                    Fechar
                                </button>
                                <button
                                    type="submit"
                                    disabled={adminPassState.loading}
                                    className="flex-1 py-2.5 rounded-xl bg-indigo-600 hover:bg-indigo-700 text-white text-xs font-black uppercase flex items-center justify-center gap-1.5 disabled:opacity-50"
                                >
                                    {adminPassState.loading ? <Loader2 size={14} className="animate-spin" /> : <Key size={14} />}
                                    {adminPassState.loading ? 'Salvando...' : 'Salvar Senha'}
                                </button>
                            </div>
                        </form>
                    </div>
                </div>
            )}

            {showAdminVikiTvModal && adminVikiTvTarget && (
                <div className="fixed inset-0 z-[110] flex items-center justify-center p-4 bg-black/60 backdrop-blur-sm animate-fade-in">
                    <div className="bg-white dark:bg-slate-900 w-full max-w-md rounded-[2rem] p-6 shadow-2xl space-y-4 border border-indigo-100 dark:border-slate-700">
                        <div className="flex items-start justify-between gap-3">
                            <div>
                                <h3 className="text-lg font-black text-gray-900 dark:text-white leading-none">{isAdminIqiyiTarget ? 'Conectar IQIYI na TV' : 'Conectar Viki na TV'}</h3>
                                <p className="text-[11px] font-bold uppercase text-indigo-400 mt-1">{adminVikiTvTarget.clientName} - {adminVikiTvTarget.serviceName}</p>
                                <p className="text-[11px] font-bold text-gray-500 mt-1">{adminVikiTvTarget.credentialEmail}</p>
                            </div>
                            <button onClick={closeAdminVikiTvModal} className="p-2 hover:bg-gray-100 dark:hover:bg-slate-800 rounded-full transition-colors">
                                <X size={18} className="text-gray-400" />
                            </button>
                        </div>

                        {!isAdminIqiyiTarget && (
                        <div className="space-y-2">
                            <p className="text-[11px] font-black uppercase text-gray-500">1. Modelo da TV</p>
                            <div className="grid grid-cols-1 gap-2">
                                {VIKI_TV_OPTIONS.map(option => (
                                    <button
                                        key={option.id}
                                        onClick={() => {
                                            setSelectedAdminVikiTvModel(option.id);
                                            setAdminVikiTvError(null);
                                        }}
                                        className={`w-full text-left px-4 py-3 rounded-xl border text-sm font-bold transition-all ${selectedAdminVikiTvModel === option.id ? 'border-blue-500 bg-blue-50 text-blue-700' : 'border-gray-200 bg-gray-50 text-gray-700 hover:bg-gray-100'}`}
                                    >
                                        {option.label}
                                    </button>
                                ))}
                            </div>
                        </div>
                        )}

                        <div className="space-y-2">
                            <p className="text-[11px] font-black uppercase text-gray-500">{isAdminIqiyiTarget ? 'Codigo da TV' : '2. Codigo da TV'}</p>
                            <input
                                value={adminVikiTvCode}
                                onChange={(e) => handleAdminVikiTvCodeChange(e.target.value)}
                                placeholder={isAdminIqiyiTarget ? 'ex: 123456' : 'ex: aaa000'}
                                className={`w-full bg-gray-50 border border-gray-200 rounded-xl px-4 py-3 text-sm font-mono tracking-wider text-gray-900 outline-none ${isAdminIqiyiTarget ? 'focus:border-emerald-500' : 'lowercase focus:border-blue-500'}`}
                            />
                            <p className="text-[11px] font-semibold text-gray-500">{isAdminIqiyiTarget ? 'Use o codigo de 6 digitos exibido na TV (iq.com/tv).' : 'Use o codigo de 6 digitos que aparece no app da Viki na TV.'}</p>
                        </div>

                        <div className="bg-gray-50 rounded-xl p-3 border border-gray-100 space-y-3">
                            <div className="flex items-center justify-between gap-2">
                                <p className="text-[10px] font-black uppercase text-gray-600">Status da conexao</p>
                                <span className={`px-2.5 py-1 rounded-lg text-[10px] font-black uppercase ${getVikiExecutionBadge(adminVikiTvExecutionStatus).className}`}>
                                    {getVikiExecutionBadge(adminVikiTvExecutionStatus).label}
                                </span>
                            </div>
                            {adminVikiTvProgressMessage && (
                                <p className="text-xs font-bold text-gray-600">{adminVikiTvProgressMessage}</p>
                            )}
                            {adminVikiTvCurrentStep && (
                                <div className="bg-white border border-gray-100 rounded-lg px-3 py-2 space-y-1">
                                    <p className="text-[10px] font-black uppercase text-gray-500">Etapa atual</p>
                                    <div className="flex items-center justify-between gap-2">
                                        <p className="text-[11px] font-bold text-gray-700">{getFriendlyStepLabel(adminVikiTvCurrentStep)}</p>
                                        <span className={`px-2 py-1 rounded-md text-[9px] font-black uppercase ${getVikiStepBadge(adminVikiTvCurrentStep.status).className}`}>
                                            {getVikiStepBadge(adminVikiTvCurrentStep.status).label}
                                        </span>
                                    </div>
                                </div>
                            )}
                        </div>

                        {adminVikiTvError && (
                            <p className="text-xs font-bold text-red-600 bg-red-50 border border-red-100 rounded-xl p-3">{adminVikiTvError}</p>
                        )}
                        {adminVikiTvBackendMessage && (
                            <p className={`text-xs font-bold rounded-xl p-3 border ${adminVikiTvExecutionStatus === 'failed' ? 'text-red-700 bg-red-50 border-red-100' : adminVikiTvExecutionStatus === 'success' ? 'text-emerald-700 bg-emerald-50 border-emerald-100' : 'text-blue-700 bg-blue-50 border-blue-100'}`}>
                                {adminVikiTvBackendMessage}
                            </p>
                        )}

                        <button
                            onClick={handleStartAdminVikiTvFlow}
                            disabled={isAdminVikiTvProcessing}
                            className={`w-full py-3 rounded-xl text-white font-black text-sm uppercase tracking-wide shadow-lg active:scale-95 transition-all ${isAdminVikiTvProcessing ? 'bg-blue-300 shadow-blue-100' : 'bg-blue-600 shadow-blue-200'}`}
                        >
                            {isAdminVikiTvProcessing ? 'Conectando TV...' : 'Conectar TV'}
                        </button>
                    </div>
                </div>
            )}

            {/* MODAL CLIENTE */}
            {clientModalOpen && (
                <div className="fixed inset-0 z-[100] bg-black/70 backdrop-blur-sm flex items-center justify-center p-4">
                    <div className="bg-white dark:bg-slate-900 w-full max-w-sm rounded-[2.5rem] p-8 shadow-2xl relative max-h-[90vh] overflow-y-auto border-4 border-indigo-50 dark:border-indigo-900/30">
                        <div className="flex justify-between items-center mb-8"><h3 className="font-black text-xl text-gray-900 dark:text-white leading-none">{clientForm.id ? 'Editar Perfil' : 'Novo Cliente'}</h3><button onClick={() => setClientModalOpen(false)} className="p-2.5 bg-indigo-50 dark:bg-slate-800 rounded-full text-indigo-400"><X size={24} /></button></div>
                        {clientForm.deleted && (() => {
                            const delDate = getClientDeletionDate(clientForm as ClientDBRow);
                            const delDays = getDaysSinceExpiration(delDate);
                            const promoSentAt = getPromotionSentAt(clientForm as ClientDBRow);
                            return (
                                <div className="mb-6 p-4 bg-red-50 dark:bg-red-950/40 border-2 border-red-200 dark:border-red-900/50 rounded-2xl space-y-2">
                                    <div className="flex items-center justify-between">
                                        <div className="flex items-center gap-2 text-red-600 dark:text-red-400">
                                            <Trash2 size={18} />
                                            <span className="text-xs font-black uppercase tracking-wider">Cliente Excluído (Lixeira)</span>
                                        </div>
                                        <span className="text-[10px] font-black bg-red-100 dark:bg-red-900/50 text-red-700 dark:text-red-300 px-2 py-0.5 rounded-md">
                                            {formatDurationLapsed(delDays)}
                                        </span>
                                    </div>
                                    <p className="text-xs font-bold text-gray-700 dark:text-gray-300">
                                        Data de Exclusão: <span className="font-black text-red-600 dark:text-red-400">{formatDeletionDateDisplay(delDate)}</span>
                                    </p>
                                    <div className="pt-2 border-t border-red-100 dark:border-red-900/30 flex items-center justify-between text-[11px]">
                                        <span className="font-bold text-gray-500">Mensagem Promocional:</span>
                                        {promoSentAt ? (
                                            <span className="font-black text-emerald-600 dark:text-emerald-400 flex items-center gap-1">
                                                <CheckCircle2 size={13} /> Já enviada em {new Date(promoSentAt).toLocaleDateString()}
                                            </span>
                                        ) : (
                                            <span className="font-black text-amber-600 dark:text-amber-400 flex items-center gap-1">
                                                <Clock size={13} /> Pendente (Não enviada)
                                            </span>
                                        )}
                                    </div>
                                </div>
                            );
                        })()}
                        <div className="space-y-6">
                            <div className="space-y-2"><label className="text-xs font-black uppercase text-indigo-400 ml-1">WhatsApp (DDD + Número)</label><input className="w-full bg-indigo-50 dark:bg-slate-800 p-4 rounded-2xl font-bold text-lg outline-none border-2 border-transparent focus:border-indigo-300" value={clientForm.phone_number} onChange={e => setClientForm({ ...clientForm, phone_number: e.target.value })} placeholder="88999991234" /></div>
                            <div className="space-y-2"><label className="text-xs font-black uppercase text-indigo-400 ml-1">Nome Completo</label><input className="w-full bg-indigo-50 dark:bg-slate-800 p-4 rounded-2xl font-bold text-lg outline-none border-2 border-transparent focus:border-indigo-300" value={clientForm.client_name} onChange={e => setClientForm({ ...clientForm, client_name: e.target.value })} placeholder="Ex: Maria Silva" /></div>
                            <div className="space-y-2"><label className="text-xs font-black uppercase text-indigo-400 ml-1">Senha do Dashboard</label><div className="relative group"><input className="w-full bg-indigo-50 dark:bg-slate-800 p-4 pl-12 rounded-2xl font-bold text-lg outline-none border-2 border-transparent focus:border-indigo-300 transition-all" value={clientForm.client_password || ''} onChange={e => setClientForm({ ...clientForm, client_password: e.target.value })} placeholder="Definir senha do cliente" /><Lock className="absolute left-4 top-4 text-indigo-300 group-focus-within:text-indigo-600" size={20} /></div><p className="text-[10px] font-bold text-gray-400 ml-1">Esta é a senha que o cliente usa para entrar no app.</p></div>
                            <div className="pt-4 space-y-5">
                                <p className="text-xs font-black uppercase text-indigo-400 tracking-widest border-b-2 border-indigo-50 pb-2">Gerenciar Assinaturas</p>
                                <div className="space-y-4">
                                    {(normalizeSubscriptions(clientForm.subscriptions, clientForm.duration_months) as string[]).map((sub, i) => {
                                        const parts = sub.split('|');
                                        const serviceName = parts[0];
                                        const startDate = parts[1];
                                        const durationStr = parts[3] || String(clientForm.duration_months || 1);
                                        const duration = parseInt(durationStr);
                                        const expiryDate = calculateExpiry(startDate, duration);
                                        const availableServiceCreds = credentials.filter(c => c.isVisible && !(c.email || '').toLowerCase().includes('demo') && matchesCredentialService(c.service, serviceName.toLowerCase()));
                                        const assignedCredId = getAssignedCredentialId(clientForm.manual_credentials, serviceName) || '';
                                        return (
                                            <div key={i} className="flex flex-col p-5 bg-gray-50 dark:bg-slate-800 rounded-3xl border border-indigo-50 dark:border-slate-700 gap-4 shadow-sm">
                                                <div className="flex justify-between items-center"><p className="font-black text-gray-800 dark:text-white uppercase">{serviceName}</p><div className="flex gap-2"><button onClick={() => { void sendWhatsAppMessage(clientForm.phone_number || '', clientForm.client_name || 'Dorameira', serviceName, expiryDate, clientForm, startDate); }} className="p-2 text-emerald-500 hover:bg-emerald-50 rounded-xl" title="Mandar cobrança WhatsApp"><MessageCircle size={20} /></button><button onClick={() => { const n = [...((clientForm.subscriptions as string[] | undefined) || [])]; n.splice(i, 1); setClientForm({ ...clientForm, subscriptions: n }); }} className="p-2 text-red-400 hover:bg-red-50 rounded-xl" title="Remover Assinatura"><Trash2 size={20} /></button></div></div>
                                                <div className="space-y-1">
                                                    <label className="text-[9px] font-black uppercase text-indigo-400 ml-1">Conta Vinculada ({availableServiceCreds.length} disponíveis)</label>
                                                    <select
                                                        className="w-full bg-white dark:bg-slate-900 p-2 rounded-xl text-xs font-bold outline-none border border-indigo-50"
                                                        value={assignedCredId}
                                                        onChange={(e) => {
                                                            const chosenId = e.target.value;
                                                            const currentManual = clientForm.manual_credentials || {};
                                                            const nextManual = {
                                                                ...currentManual,
                                                                [serviceName]: chosenId,
                                                                [getCanonicalServiceKey(serviceName)]: chosenId
                                                            };
                                                            setClientForm({ ...clientForm, manual_credentials: nextManual });
                                                        }}
                                                    >
                                                        <option value="">-- Automático (Distribuição por igual) --</option>
                                                        {availableServiceCreds.map(c => (
                                                            <option key={c.id} value={c.id}>📧 {c.email}</option>
                                                        ))}
                                                    </select>
                                                </div>
                                                <div className="space-y-3"><div className="grid grid-cols-2 gap-3"><div className="space-y-1"><label className="text-[9px] font-black uppercase text-indigo-400 ml-1">Data de Início</label><input type="date" className="w-full bg-white dark:bg-slate-900 p-2 rounded-xl text-xs font-bold outline-none border border-indigo-50" value={toDateInput(startDate)} onChange={(e) => { const n = [...((clientForm.subscriptions as string[] | undefined) || [])]; if (n[i]) { const p = n[i].split('|'); n[i] = `${p[0]}|${new Date(e.target.value).toISOString()}|${p[2]}|${p[3] || '1'}|${p[4] || ''}|${p[5] || p[1]}`; setClientForm({ ...clientForm, subscriptions: n }); } }} /></div><div className="space-y-1"><label className="text-[9px] font-black uppercase text-indigo-400 ml-1">Plano</label><div className="flex gap-1.5"><select className="flex-1 bg-white dark:bg-slate-900 p-2 rounded-xl text-xs font-black outline-none border border-indigo-50 h-[34px]" value={durationStr} onChange={(e) => { const n = [...((clientForm.subscriptions as string[] | undefined) || [])]; if (n[i]) { const p = n[i].split('|'); n[i] = `${p[0]}|${p[1]}|${p[2]}|${e.target.value}|${p[4] || ''}|${p[5] || p[1]}`; setClientForm({ ...clientForm, subscriptions: n }); } }}>{PLAN_OPTIONS.map(opt => <option key={opt.value} value={opt.value}>{opt.label}</option>)}</select><button onClick={() => handleModalSmartRenew(i)} className="p-1.5 bg-indigo-600 text-white rounded-xl shadow-sm hover:bg-indigo-700 transition-all active:scale-90" title="Renovação Inteligente"><Zap size={16} /></button></div></div></div><div className="grid grid-cols-1 gap-2"><div className="bg-indigo-50/50 dark:bg-slate-900/50 p-2.5 rounded-xl border border-indigo-100/50 flex justify-between items-center"><span className="text-[9px] font-black text-indigo-400 uppercase">Fim</span><span className="text-xs font-black text-indigo-600">{expiryDate.toLocaleDateString()}</span></div></div><div className="flex gap-2 items-center mt-2"><input type="number" min="1" max="365" placeholder="Dias" className="w-20 bg-white dark:bg-slate-900 p-2 rounded-xl text-xs font-bold outline-none border border-emerald-200 focus:border-emerald-400 text-center" value={daysToAddInputs[i] || ''} onChange={(e) => setDaysToAddInputs({ ...daysToAddInputs, [i]: parseInt(e.target.value) || 0 })} /><button onClick={() => { handleModalAddDays(i, daysToAddInputs[i] || 0); setDaysToAddInputs({ ...daysToAddInputs, [i]: 0 }); }} className="flex-1 bg-emerald-500 text-white p-2 rounded-xl text-[10px] font-black uppercase hover:bg-emerald-600 transition-all flex items-center justify-center gap-1" title="Adicionar dias manualmente à assinatura"><Plus size={14} /> Adicionar Dias</button></div></div>
                                            </div>
                                        );
                                    })}
                                </div>
                                <div className="p-6 bg-indigo-50/50 dark:bg-slate-800 rounded-[2.5rem] border-2 border-dashed border-indigo-100 dark:border-slate-700 space-y-4"><p className="text-[10px] font-black uppercase text-indigo-400 text-center">Adicionar Novo Aplicativo</p><div className="grid grid-cols-2 gap-3"><select className="w-full bg-white dark:bg-slate-900 p-3 rounded-2xl font-bold text-xs outline-none border border-indigo-50" value={newSubService} onChange={e => setNewSubService(e.target.value)}>{SERVICES.map(s => <option key={s} value={s}>{s}</option>)}</select><select className="w-full bg-white dark:bg-slate-900 p-3 rounded-2xl font-bold text-xs outline-none border border-indigo-50" value={newSubPlan} onChange={e => setNewSubPlan(e.target.value)}>{PLAN_OPTIONS.map(opt => <option key={opt.value} value={opt.value}>{opt.label}</option>)}</select></div><button onClick={() => { const now = new Date().toISOString(); setClientForm({ ...clientForm, subscriptions: [...((clientForm.subscriptions as string[] | undefined) || []), `${newSubService}|${now}|0|${newSubPlan}||${now}`] }); }} className="w-full bg-indigo-600 text-white p-4 rounded-2xl flex items-center justify-center gap-2 font-black text-xs uppercase shadow-md"><Plus size={18} /> Incluir Plano</button></div>
                            </div>
                            <div className="pt-4 space-y-2">
                                <label className="text-xs font-black uppercase text-indigo-400 ml-1">Observações (Interno)</label>
                                <textarea
                                    className="w-full bg-indigo-50 dark:bg-slate-800 p-4 rounded-2xl font-bold text-sm outline-none border-2 border-transparent focus:border-indigo-300 resize-none h-24"
                                    placeholder="Ex: Cliente prefere contato via WhatsApp..."
                                    value={clientForm.observation || ''}
                                    onChange={e => setClientForm({ ...clientForm, observation: e.target.value })}
                                />
                            </div>
                            <button onClick={handleSaveClient} disabled={savingClient} className="w-full bg-indigo-600 text-white font-black py-5 rounded-3xl shadow-xl mt-6 active:scale-95 transition-transform">{savingClient ? <Loader2 className="w-6 h-6 animate-spin mx-auto" /> : 'Salvar Alterações'}</button>
                            {clientForm.id && (
                                <button
                                    type="button"
                                    onClick={() => setPermanentDeleteTarget(clientForm as ClientDBRow)}
                                    className="w-full bg-red-50 dark:bg-red-950/40 text-red-600 dark:text-red-400 border border-red-200 dark:border-red-900/50 hover:bg-red-600 hover:text-white font-black py-3.5 rounded-2xl text-xs uppercase tracking-wider transition-all flex items-center justify-center gap-2"
                                >
                                    <Trash2 size={16} /> Apagar Cliente Permanentemente
                                </button>
                            )}
                        </div>
                    </div>
                </div>
            )}

            {/* MODAL CONTA */}
            {credModalOpen && (
                <div className="fixed inset-0 z-[100] bg-black/70 backdrop-blur-sm flex items-center justify-center p-4">
                    <div className="bg-white dark:bg-slate-900 w-full max-w-sm rounded-[2.5rem] p-8 shadow-2xl relative border border-indigo-100"><div className="flex justify-between items-center mb-8"><h3 className="font-black text-xl text-gray-900 dark:text-white leading-none">{credForm.id ? 'Editar Conta' : 'Nova Conta'}</h3><button onClick={() => setCredModalOpen(false)} className="p-2.5 bg-gray-100 dark:bg-slate-800 rounded-full text-gray-400"><X size={24} /></button></div><div className="space-y-5"><div className="space-y-2"><label className="text-xs font-black uppercase text-indigo-400 ml-1">Serviço</label><select className="w-full bg-indigo-50 dark:bg-slate-800 p-4 rounded-2xl font-bold text-lg outline-none border border-indigo-100" value={credForm.service} onChange={e => setCredForm({ ...credForm, service: e.target.value })}>{SERVICES.map(s => <option key={s} value={s}>{s}</option>)}</select></div><div className="space-y-2"><label className="text-xs font-black uppercase text-indigo-400 ml-1">E-mail / Login</label><input className="w-full bg-indigo-50 dark:bg-slate-800 p-4 rounded-2xl font-bold text-lg outline-none border border-indigo-100" value={credForm.email} onChange={e => setCredForm({ ...credForm, email: e.target.value })} placeholder="email@exemplo.com" /></div><div className="space-y-2"><label className="text-xs font-black uppercase text-indigo-400 ml-1">Senha</label><input className="w-full bg-indigo-50 dark:bg-slate-800 p-4 rounded-2xl font-bold text-lg outline-none border border-indigo-100" value={credForm.password} onChange={e => setCredForm({ ...credForm, password: e.target.value })} placeholder="******" /></div><div className="space-y-2"><label className="text-xs font-black uppercase text-indigo-400 ml-1">Data de Publicação</label><input type="datetime-local" className="w-full bg-indigo-50 dark:bg-slate-800 p-4 rounded-2xl font-bold text-lg outline-none border border-indigo-100" value={toLocalInput(credForm.publishedAt || new Date().toISOString())} onChange={e => setCredForm({ ...credForm, publishedAt: new Date(e.target.value).toISOString() })} /></div><button onClick={handleSaveCred} disabled={loading} className="w-full bg-indigo-600 text-white font-black py-5 rounded-3xl shadow-xl mt-6 active:scale-95 transition-transform">{loading ? <Loader2 className="animate-spin w-6 h-6 mx-auto" /> : 'Salvar Dados'}</button></div></div>
                </div>
            )}

            {/* MODAL CONFIRMAÇÃO EXCLUSÃO PERMANENTE */}
            {permanentDeleteTarget && (
                <div className="fixed inset-0 z-[120] bg-black/75 backdrop-blur-sm flex items-center justify-center p-4">
                    <div className="bg-white dark:bg-slate-900 w-full max-w-md rounded-[2.5rem] p-7 shadow-2xl border-2 border-red-200 dark:border-red-900/50 space-y-5">
                        <div className="flex items-center gap-3">
                            <div className="p-3 bg-red-100 dark:bg-red-900/40 text-red-600 rounded-2xl">
                                <Trash2 size={24} />
                            </div>
                            <div>
                                <h3 className="text-lg font-black text-gray-900 dark:text-white leading-tight">
                                    Você realmente deseja excluir?
                                </h3>
                                <p className="text-xs font-bold text-red-500 uppercase tracking-wider mt-0.5">
                                    Exclusão Permanente do Banco de Dados
                                </p>
                            </div>
                        </div>

                        <div className="p-4 rounded-2xl bg-red-50 dark:bg-red-950/30 border border-red-100 dark:border-red-900/40 text-xs space-y-1">
                            <p className="font-black text-gray-800 dark:text-white text-sm">
                                {permanentDeleteTarget.client_name || 'Sem Nome'}
                            </p>
                            <p className="font-bold text-gray-600 dark:text-gray-300">
                                WhatsApp: {permanentDeleteTarget.phone_number}
                            </p>
                            <p className="text-red-600 dark:text-red-400 font-bold pt-1">
                                Atenção: esta ação apagará o cliente definitivamente do sistema e não poderá ser desfeita.
                            </p>
                        </div>

                        <div className="flex gap-3 pt-1">
                            <button
                                type="button"
                                disabled={deletingPermanent}
                                onClick={() => setPermanentDeleteTarget(null)}
                                className="flex-1 py-3.5 rounded-2xl bg-gray-100 dark:bg-slate-800 text-gray-700 dark:text-gray-200 font-black text-xs uppercase hover:bg-gray-200 transition-all"
                            >
                                Cancelar
                            </button>
                            <button
                                type="button"
                                disabled={deletingPermanent}
                                onClick={handleConfirmPermanentDelete}
                                className="flex-1 py-3.5 rounded-2xl bg-red-600 hover:bg-red-700 text-white font-black text-xs uppercase shadow-lg shadow-red-600/20 transition-all flex items-center justify-center gap-2"
                            >
                                {deletingPermanent ? <Loader2 size={16} className="animate-spin" /> : <Trash2 size={16} />}
                                Sim, Excluir
                            </button>
                        </div>
                    </div>
                </div>
            )}
        </div>
    );
};

