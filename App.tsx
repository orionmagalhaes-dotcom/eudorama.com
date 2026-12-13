import React, { useState, useEffect, useCallback, useRef, lazy, Suspense } from 'react';
import Login from './components/Login';
import Dashboard from './components/Dashboard';
import NameModal from './components/NameModal';
import Toast from './components/Toast';
import { User, Dorama } from './types';

const DoramaList = lazy(() => import('./components/DoramaList'));
const CheckoutModal = lazy(() => import('./components/CheckoutModal'));
import {
  addDoramaToDB,
  updateDoramaInDB,
  removeDoramaFromDB,
  getUserDoramasFromDB,
  addLocalDorama,
  refreshUserProfile,
  updateLastActive,
  supabase,
  checkInfinityPayPaymentStatus,
  getInfinityPayOrderContext,
  renewClientSubscriptionsAfterInfinityPayment,
  ADMIN_SESSION_TOKEN_KEY,
  getAdminSessionVersion,
  rotateAdminSessionVersion
} from './services/clientService';
import { Heart, X, CheckCircle2, MessageCircle, Gift, Sparkles, Home, Tv2, Palette, LogOut, AlertTriangle } from 'lucide-react';

const AdminLogin = lazy(() => import('./components/AdminLogin'));
const AdminPanel = lazy(() => import('./components/AdminPanel').then(mod => ({ default: mod.AdminPanel })));

type PwaInstallResult = 'prompted' | 'already_installed' | 'ios_manual' | 'unsupported';

interface BeforeInstallPromptEvent extends Event {
  prompt: () => Promise<void>;
  userChoice: Promise<{ outcome: 'accepted' | 'dismissed'; platform: string }>;
}

const INFINITY_PAY_HANDLE = (import.meta as any).env?.VITE_INFINITY_PAY_HANDLE || 'orion_magalhaes';
const INFINITY_PAY_ORDER_STORAGE_PREFIX = 'eudorama_ip_order_';
const INFINITY_PAY_CHECK_RETRY_ATTEMPTS = 4;
const INFINITY_PAY_CHECK_RETRY_DELAY_MS = 1800;
const INFINITY_PAY_NETWORK_FAILURE_HINTS = [
  'failed to fetch',
  'networkerror',
  'load failed',
  'fetch failed',
  'falha de rede',
  'erro de rede',
  'network request failed'
];
const normalizePhoneDigits = (value: string) => String(value || '').replace(/\D/g, '');

const App: React.FC = () => {
  const [currentUser, setCurrentUser] = useState<User | null>(null);
  const [isAdminMode, setIsAdminMode] = useState(false);
  const [isAdminLoggedIn, setIsAdminLoggedIn] = useState(false);
  const [activeTab, setActiveTab] = useState<'home' | 'watching' | 'favorites' | 'completed'>('home');
  const [isRefreshing, setIsRefreshing] = useState(false);
  const [syncTrigger, setSyncTrigger] = useState(0);

  const [showPalette, setShowPalette] = useState(false);
  const [isCheckoutOpen, setIsCheckoutOpen] = useState(false);
  const [checkoutType, setCheckoutType] = useState<'renewal' | 'gift' | 'new_sub' | 'early_renewal'>('renewal');
  const [checkoutTargetService, setCheckoutTargetService] = useState<string | null>(null);
  const [toast, setToast] = useState<{ message: string; type: 'success' | 'error' } | null>(null);

  const [isModalOpen, setIsModalOpen] = useState(false);
  const [modalType, setModalType] = useState<'watching' | 'favorites' | 'completed'>('watching');
  const [editingDorama, setEditingDorama] = useState<Dorama | null>(null);

  const [newDoramaName, setNewDoramaName] = useState('');
  const [newDoramaSeason, setNewDoramaSeason] = useState('1');
  const [newDoramaTotalEp, setNewDoramaTotalEp] = useState('16');
  const [newDoramaRating, setNewDoramaRating] = useState(5);

  const [isDeleteModalOpen, setIsDeleteModalOpen] = useState(false);
  const [doramaToDelete, setDoramaToDelete] = useState<string | null>(null);
  const [isDeleting, setIsDeleting] = useState(false);

  const [showNameModal, setShowNameModal] = useState(false);
  const [deferredInstallPrompt, setDeferredInstallPrompt] = useState<BeforeInstallPromptEvent | null>(null);
  const [isPwaInstalled, setIsPwaInstalled] = useState(false);
  const lastRefreshRef = useRef<number>(0);
  const infinityPaymentProcessingRef = useRef<Set<string>>(new Set());
  const isLikelyInfinityNetworkFailure = useCallback((message: string) => {
    const normalized = String(message || '').toLowerCase();
    return INFINITY_PAY_NETWORK_FAILURE_HINTS.some((hint) => normalized.includes(hint));
  }, []);

  const handleInstallPwa = useCallback(async (): Promise<PwaInstallResult> => {
    if (isPwaInstalled) return 'already_installed';

    if (deferredInstallPrompt) {
      await deferredInstallPrompt.prompt();
      await deferredInstallPrompt.userChoice;
      setDeferredInstallPrompt(null);
      return 'prompted';
    }

    const userAgent = window.navigator.userAgent.toLowerCase();
    const isIos = /iphone|ipad|ipod/.test(userAgent);
    if (isIos) return 'ios_manual';

    return 'unsupported';
  }, [deferredInstallPrompt, isPwaInstalled]);

  const handleRefreshSession = useCallback(async (silent: boolean = false) => {
    if (!currentUser) return;
    lastRefreshRef.current = Date.now();
    if (!silent) setIsRefreshing(true);

    const { user, error } = await refreshUserProfile(currentUser.phoneNumber);
    if (user) {
      setCurrentUser(prev => {
        if (!prev) return user;
        const updatedUser = {
          ...user,
          watching: prev.watching,
          favorites: prev.favorites,
          completed: prev.completed
        };

        const userData = JSON.stringify(updatedUser);
        if (localStorage.getItem('eudorama_session')) localStorage.setItem('eudorama_session', userData);
        else sessionStorage.setItem('eudorama_session', userData);

        return updatedUser;
      });
      if (!silent) setToast({ message: 'Sincronizado!', type: 'success' });
      setSyncTrigger(prev => prev + 1);
    } else if (!silent) {
      setToast({ message: error || 'Erro de sincronização.', type: 'error' });
    }
    if (!silent) setIsRefreshing(false);
  }, [currentUser?.phoneNumber]);

  useEffect(() => {
    let savedSession = localStorage.getItem('eudorama_session');
    if (!savedSession) savedSession = sessionStorage.getItem('eudorama_session');

    if (savedSession) {
      try {
        const user = JSON.parse(savedSession);
        if (user && user.phoneNumber) {
          setCurrentUser(user);
          getUserDoramasFromDB(user.phoneNumber).then(doramas => {
            setCurrentUser(prev => (prev ? { ...prev, ...doramas } : null));
          });
          setTimeout(() => handleRefreshSession(true), 0);
        }
      } catch {
        localStorage.removeItem('eudorama_session');
        sessionStorage.removeItem('eudorama_session');
      }
    }

    const adminSessionLocal = localStorage.getItem('eudorama_admin_session');
    const adminSessionSession = sessionStorage.getItem('eudorama_admin_session');
    if (adminSessionLocal === 'true' || adminSessionSession === 'true') {
      const localToken = localStorage.getItem(ADMIN_SESSION_TOKEN_KEY) || sessionStorage.getItem(ADMIN_SESSION_TOKEN_KEY);
      void getAdminSessionVersion().then((serverToken) => {
        if (serverToken && localToken !== serverToken) {
          localStorage.removeItem('eudorama_admin_session');
          sessionStorage.removeItem('eudorama_admin_session');
          localStorage.removeItem(ADMIN_SESSION_TOKEN_KEY);
          sessionStorage.removeItem(ADMIN_SESSION_TOKEN_KEY);
          setIsAdminLoggedIn(false);
          setIsAdminMode(true);
        } else {
          setIsAdminMode(true);
          setIsAdminLoggedIn(true);
        }
      });
    }
  }, []);

  useEffect(() => {
    if (!currentUser?.phoneNumber || isAdminMode) return;
    const onResume = () => {
      if (document.visibilityState && document.visibilityState !== 'visible') return;
      if (Date.now() - lastRefreshRef.current < 30_000) return;
      void handleRefreshSession(true);
    };
    window.addEventListener('focus', onResume);
    document.addEventListener('visibilitychange', onResume);
    return () => {
      window.removeEventListener('focus', onResume);
      document.removeEventListener('visibilitychange', onResume);
    };
  }, [currentUser?.phoneNumber, isAdminMode, handleRefreshSession]);

  useEffect(() => {
    if (!isAdminLoggedIn) return;
    let cancelled = false;
    const checkSessionValid = async () => {
      const serverToken = await getAdminSessionVersion();
      if (cancelled || !serverToken) return;
      const localToken = localStorage.getItem(ADMIN_SESSION_TOKEN_KEY) || sessionStorage.getItem(ADMIN_SESSION_TOKEN_KEY);
      if (localToken !== serverToken) {
        localStorage.removeItem('eudorama_admin_session');
        sessionStorage.removeItem('eudorama_admin_session');
        localStorage.removeItem(ADMIN_SESSION_TOKEN_KEY);
        sessionStorage.removeItem(ADMIN_SESSION_TOKEN_KEY);
        setIsAdminLoggedIn(false);
        setIsAdminMode(true);
      }
    };
    const onFocusOrVisible = () => {
      if (document.visibilityState === 'visible') void checkSessionValid();
    };
    window.addEventListener('focus', onFocusOrVisible);
    document.addEventListener('visibilitychange', onFocusOrVisible);
    const intervalId = window.setInterval(() => {
      void checkSessionValid();
    }, 30_000);
    return () => {
      cancelled = true;
      window.removeEventListener('focus', onFocusOrVisible);
      document.removeEventListener('visibilitychange', onFocusOrVisible);
      window.clearInterval(intervalId);
    };
  }, [isAdminLoggedIn]);

  useEffect(() => {
    const detectStandaloneMode = () => {
      const nav = window.navigator as Navigator & { standalone?: boolean };
      const standalone = window.matchMedia('(display-mode: standalone)').matches || nav.standalone === true;
      setIsPwaInstalled(standalone);
    };

    const handleBeforeInstallPrompt = (event: Event) => {
      event.preventDefault();
      setDeferredInstallPrompt(event as BeforeInstallPromptEvent);
    };

    const handleAppInstalled = () => {
      setDeferredInstallPrompt(null);
      setIsPwaInstalled(true);
    };

    detectStandaloneMode();
    window.addEventListener('beforeinstallprompt', handleBeforeInstallPrompt as EventListener);
    window.addEventListener('appinstalled', handleAppInstalled);

    return () => {
      window.removeEventListener('beforeinstallprompt', handleBeforeInstallPrompt as EventListener);
      window.removeEventListener('appinstalled', handleAppInstalled);
    };
  }, []);

  useEffect(() => {
    if (!currentUser || isAdminMode) return;

    const clientChannel = supabase
      .channel(`user-sync-${currentUser.phoneNumber}`)
      .on(
        'postgres_changes',
        { event: 'UPDATE', schema: 'public', table: 'clients', filter: `phone_number=eq.${currentUser.phoneNumber}` },
        () => handleRefreshSession(true)
      )
      .subscribe();

    const onFocus = () => {
      const now = Date.now();
      if (now - lastRefreshRef.current > 30000) {
        lastRefreshRef.current = now;
        handleRefreshSession(true);
      }
    };

    window.addEventListener('focus', onFocus);
    return () => {
      supabase.removeChannel(clientChannel);
      window.removeEventListener('focus', onFocus);
    };
  }, [currentUser?.phoneNumber, isAdminMode, handleRefreshSession]);

  useEffect(() => {
    if (!currentUser || isAdminMode) return;
    const performHeartbeat = () => {
      if (document.visibilityState === 'visible') updateLastActive(currentUser.phoneNumber);
    };
    performHeartbeat();
    const heartbeatInterval = setInterval(performHeartbeat, 15 * 60 * 1000);
    return () => clearInterval(heartbeatInterval);
  }, [currentUser?.phoneNumber, isAdminMode]);

  useEffect(() => {
    if (!currentUser || isAdminMode) return;

    const url = new URL(window.location.href);
    const orderNsu = url.searchParams.get('order_nsu');
    const transactionNsu = url.searchParams.get('transaction_nsu');
    const slug = url.searchParams.get('slug');
    const receiptUrl = url.searchParams.get('receipt_url');
    const captureMethod = url.searchParams.get('capture_method');
    if (!orderNsu || !transactionNsu || !slug) return;
    if (infinityPaymentProcessingRef.current.has(orderNsu)) return;

    infinityPaymentProcessingRef.current.add(orderNsu);

    const clearInfinityPayQueryParams = () => {
      const cleanUrl = new URL(window.location.href);
      [
        'ip_checkout_return',
        'order_nsu',
        'transaction_nsu',
        'slug',
        'capture_method',
        'receipt_url'
      ].forEach((param) => cleanUrl.searchParams.delete(param));
      window.history.replaceState({}, '', `${cleanUrl.pathname}${cleanUrl.search}${cleanUrl.hash}`);
    };

    const processInfinityPayReturn = async () => {
      const doneKey = `eudorama_ip_done_${orderNsu}`;
      const pendingKey = `${INFINITY_PAY_ORDER_STORAGE_PREFIX}${orderNsu}`;

      if (sessionStorage.getItem(doneKey) === '1') {
        clearInfinityPayQueryParams();
        return;
      }

      let servicesToRenew: string[] = [];
      let hasLocalOrderContext = false;
      let hasBackendOrderContext = false;
      let backendOrderPaid = false;
      try {
        const pendingRaw = localStorage.getItem(pendingKey);
        if (pendingRaw) {
          const pendingData = JSON.parse(pendingRaw);
          if (
            pendingData &&
            pendingData.phoneNumber === currentUser.phoneNumber &&
            Array.isArray(pendingData.services)
          ) {
            servicesToRenew = pendingData.services
              .map((service: any) => String(service || '').trim())
              .filter((service: string) => service.length > 0);
            hasLocalOrderContext = servicesToRenew.length > 0;
          }
        }
      } catch (e) {
        console.warn('Falha ao recuperar pedido pendente do InfinityPay:', e);
      }

      const hydrateOrderFromBackend = async () => {
        const orderLookup = await getInfinityPayOrderContext(orderNsu);
        if (orderLookup.success && orderLookup.order) {
          const backendPhone = normalizePhoneDigits(orderLookup.order.phoneNumber || '');
          const currentPhone = normalizePhoneDigits(currentUser.phoneNumber || '');
          const sameOwner = !!backendPhone && !!currentPhone && backendPhone === currentPhone;

          if (!sameOwner) {
            if (backendPhone && currentPhone && backendPhone !== currentPhone) {
              console.warn('Pedido InfinityPay pertence a outro cliente e nao sera renovado neste login.');
            }
            return;
          }

          hasBackendOrderContext = true;
          backendOrderPaid = orderLookup.order.paid === true;

          if (servicesToRenew.length === 0) {
            servicesToRenew = (orderLookup.order.services || [])
              .map((service) => String(service || '').trim())
              .filter((service) => service.length > 0);
          }

          if (servicesToRenew.length > 0) {
            try {
              localStorage.setItem(
                pendingKey,
                JSON.stringify({
                  phoneNumber: currentUser.phoneNumber,
                  services: servicesToRenew,
                  createdAt: new Date().toISOString(),
                  source: 'backend_order_lookup'
                })
              );
            } catch (e) {
              console.warn('Falha ao salvar pedido recuperado do backend no armazenamento local.', e);
            }
          }
          return;
        }

        if (orderLookup.message) {
          console.warn('Nao foi possivel recuperar pedido InfinityPay no backend:', orderLookup.message);
        }
      };

      if (servicesToRenew.length === 0) {
        await hydrateOrderFromBackend();
      }

      let paymentCheck = await checkInfinityPayPaymentStatus({
        handle: INFINITY_PAY_HANDLE,
        orderNsu,
        transactionNsu,
        slug
      });
      let usedReturnParamsFallback = false;

      for (let attempt = 1; attempt < INFINITY_PAY_CHECK_RETRY_ATTEMPTS; attempt++) {
        const msg = String(paymentCheck.message || '').toLowerCase();
        const shouldRetryFailure = !paymentCheck.success && (
          msg.includes('failed check') ||
          msg.includes('temporar') ||
          msg.includes('timeout') ||
          isLikelyInfinityNetworkFailure(msg)
        );
        const shouldRetryPending = paymentCheck.success && !paymentCheck.paid;
        const shouldRetry = shouldRetryFailure || shouldRetryPending;
        if (!shouldRetry) break;

        await new Promise((resolve) => setTimeout(resolve, INFINITY_PAY_CHECK_RETRY_DELAY_MS));
        paymentCheck = await checkInfinityPayPaymentStatus({
          handle: INFINITY_PAY_HANDLE,
          orderNsu,
          transactionNsu,
          slug
        });
      }

      if ((!paymentCheck.success || !paymentCheck.paid) && !hasBackendOrderContext) {
        await hydrateOrderFromBackend();
      }

      if (!paymentCheck.success && backendOrderPaid) {
        paymentCheck = {
          ...paymentCheck,
          success: true,
          paid: true,
          status: String(paymentCheck.status || 'PAID_BACKEND_CONTEXT')
        };
      }

      if (!paymentCheck.success) {
        const hasReceiptEvidence = typeof receiptUrl === 'string' && receiptUrl.trim().startsWith('http');
        const hasCheckoutReturnEvidence = hasReceiptEvidence || (!!transactionNsu && !!slug);
        const hasPendingServices = servicesToRenew.length > 0;
        const hasTrustedOrderContext = hasLocalOrderContext || hasBackendOrderContext;
        const canFallbackWithReturnData =
          hasCheckoutReturnEvidence &&
          hasPendingServices &&
          hasTrustedOrderContext &&
          isLikelyInfinityNetworkFailure(paymentCheck.message || '');

        if (canFallbackWithReturnData) {
          usedReturnParamsFallback = true;
          paymentCheck = {
            ...paymentCheck,
            success: true,
            paid: true,
            status: String(captureMethod || paymentCheck.status || 'RETURN_PARAMS_FALLBACK')
          };
        }
      }

      if (!paymentCheck.success) {
        setToast({ message: paymentCheck.message || 'Nao foi possivel validar pagamento no InfinityPay.', type: 'error' });
        clearInfinityPayQueryParams();
        return;
      }

      if (!paymentCheck.paid) {
        setToast({ message: 'Pagamento ainda nao confirmado pelo InfinityPay.', type: 'error' });
        clearInfinityPayQueryParams();
        return;
      }

      if (servicesToRenew.length === 0) {
        sessionStorage.setItem(doneKey, '1');
        localStorage.removeItem(pendingKey);
        setToast({ message: 'Pagamento confirmado, mas sem assinaturas mapeadas para renovacao automatica.', type: 'error' });
        clearInfinityPayQueryParams();
        return;
      }

      const renewalResult = await renewClientSubscriptionsAfterInfinityPayment(currentUser.phoneNumber, servicesToRenew);
      if (!renewalResult.success) {
        setToast({ message: renewalResult.msg || 'Pagamento confirmado, mas falhou a renovacao automatica.', type: 'error' });
        clearInfinityPayQueryParams();
        return;
      }

      sessionStorage.setItem(doneKey, '1');
      localStorage.removeItem(pendingKey);
      await handleRefreshSession(true);
      setToast({
        message: usedReturnParamsFallback
          ? `Pagamento confirmado pelo retorno do checkout e renovacao aplicada: ${renewalResult.renewedServices.join(', ')}`
          : `Pagamento confirmado e renovacao aplicada: ${renewalResult.renewedServices.join(', ')}`,
        type: 'success'
      });
      clearInfinityPayQueryParams();
    };

    processInfinityPayReturn().finally(() => {
      infinityPaymentProcessingRef.current.delete(orderNsu);
    });
  }, [currentUser?.phoneNumber, isAdminMode, handleRefreshSession, isLikelyInfinityNetworkFailure]);

  useEffect(() => {
    if (currentUser && (currentUser.name === 'Dorameira' || !currentUser.name)) setShowNameModal(true);
  }, [currentUser?.name]);

  const handleLogin = (user: User, remember: boolean = false) => {
    setCurrentUser(user);
    const userData = JSON.stringify(user);
    if (remember) {
      localStorage.setItem('eudorama_session', userData);
      sessionStorage.removeItem('eudorama_session');
    } else {
      sessionStorage.setItem('eudorama_session', userData);
      localStorage.removeItem('eudorama_session');
    }
  };

  const handleUpdateUser = (updatedUser: User) => {
    setCurrentUser(updatedUser);
    const userData = JSON.stringify(updatedUser);
    if (localStorage.getItem('eudorama_session')) localStorage.setItem('eudorama_session', userData);
    else sessionStorage.setItem('eudorama_session', userData);
  };

  const handleLogout = () => {
    setCurrentUser(null);
    setActiveTab('home');
    localStorage.removeItem('eudorama_session');
    sessionStorage.removeItem('eudorama_session');
  };

  const handleNameSaved = (newName: string) => {
    if (currentUser) handleUpdateUser({ ...currentUser, name: newName });
    setShowNameModal(false);
  };

  const handleAdminClick = async () => {
    setIsAdminMode(true);
    const hasSession = localStorage.getItem('eudorama_admin_session') === 'true' || sessionStorage.getItem('eudorama_admin_session') === 'true';
    if (!hasSession) {
      setIsAdminLoggedIn(false);
      return;
    }
    const serverToken = await getAdminSessionVersion();
    const localToken = localStorage.getItem(ADMIN_SESSION_TOKEN_KEY) || sessionStorage.getItem(ADMIN_SESSION_TOKEN_KEY);
    if (serverToken && localToken !== serverToken) {
      localStorage.removeItem('eudorama_admin_session');
      sessionStorage.removeItem('eudorama_admin_session');
      localStorage.removeItem(ADMIN_SESSION_TOKEN_KEY);
      sessionStorage.removeItem(ADMIN_SESSION_TOKEN_KEY);
      setIsAdminLoggedIn(false);
      return;
    }
    setIsAdminLoggedIn(true);
  };

  const handleAdminSuccess = async (remember: boolean) => {
    let token = await getAdminSessionVersion();
    if (!token) {
      token = await rotateAdminSessionVersion();
    }
    setIsAdminLoggedIn(true);
    if (remember) {
      localStorage.setItem('eudorama_admin_session', 'true');
      if (token) localStorage.setItem(ADMIN_SESSION_TOKEN_KEY, token);
      sessionStorage.removeItem('eudorama_admin_session');
      sessionStorage.removeItem(ADMIN_SESSION_TOKEN_KEY);
    } else {
      sessionStorage.setItem('eudorama_admin_session', 'true');
      if (token) sessionStorage.setItem(ADMIN_SESSION_TOKEN_KEY, token);
      localStorage.removeItem('eudorama_admin_session');
      localStorage.removeItem(ADMIN_SESSION_TOKEN_KEY);
    }
  };

  const handleAdminLogout = () => {
    setIsAdminLoggedIn(false);
    setIsAdminMode(false);
    localStorage.removeItem('eudorama_admin_session');
    sessionStorage.removeItem('eudorama_admin_session');
    localStorage.removeItem(ADMIN_SESSION_TOKEN_KEY);
    sessionStorage.removeItem(ADMIN_SESSION_TOKEN_KEY);
  };

  const handleOpenCheckout = (type: 'renewal' | 'gift' | 'new_sub' | 'early_renewal', targetService?: string) => {
    setCheckoutType(type);
    setCheckoutTargetService(targetService || null);
    setIsCheckoutOpen(true);
  };

  const handleUpdateDorama = async (updatedDorama: Dorama) => {
    if (!currentUser || activeTab === 'home') return;
    const listKey = activeTab === 'favorites' ? 'favorites' : (activeTab === 'completed' ? 'completed' : 'watching');
    const newList = currentUser[listKey as 'watching' | 'favorites' | 'completed'].map(d => d.id === updatedDorama.id ? updatedDorama : d);
    const newUserState = { ...currentUser, [listKey]: newList };
    handleUpdateUser(newUserState);
    addLocalDorama(currentUser.phoneNumber, listKey as 'watching' | 'favorites' | 'completed', updatedDorama);
    const success = await updateDoramaInDB(updatedDorama);
    setToast({ message: success ? 'Salvo com sucesso!' : 'Erro ao salvar.', type: success ? 'success' : 'error' });
  };

  const handleConfirmDelete = async () => {
    if (!currentUser || !doramaToDelete) return;
    setIsDeleting(true);
    const listKey = activeTab === 'favorites' ? 'favorites' : (activeTab === 'completed' ? 'completed' : 'watching');
    const newList = currentUser[listKey as 'watching' | 'favorites' | 'completed'].filter(d => d.id !== doramaToDelete);
    handleUpdateUser({ ...currentUser, [listKey]: newList });
    const success = await removeDoramaFromDB(doramaToDelete);
    setIsDeleting(false);
    setIsDeleteModalOpen(false);
    setDoramaToDelete(null);
    setToast({ message: success ? 'Dorama removido!' : 'Erro ao remover.', type: success ? 'success' : 'error' });
  };

  const getModalTitle = () => {
    if (editingDorama) return 'Editar Dorama';
    if (modalType === 'favorites') return 'Novo Favorito';
    if (modalType === 'completed') return 'Dorama Finalizado';
    return 'O que está vendo?';
  };

  if (isAdminMode) {
    if (isAdminLoggedIn) {
      return (
        <Suspense fallback={<div className="min-h-screen flex items-center justify-center text-sm font-bold text-gray-500">Carregando painel...</div>}>
          <AdminPanel onLogout={handleAdminLogout} />
        </Suspense>
      );
    }
    return (
      <Suspense fallback={<div className="min-h-screen flex items-center justify-center text-sm font-bold text-gray-500">Carregando login admin...</div>}>
        <AdminLogin onSuccess={handleAdminSuccess} onBack={() => setIsAdminMode(false)} />
      </Suspense>
    );
  }

  if (!currentUser) return <Login onLogin={handleLogin} onAdminClick={handleAdminClick} />;

  const openAddModal = (type: 'watching' | 'favorites' | 'completed') => {
    setModalType(type);
    setEditingDorama(null);
    setNewDoramaName('');
    setNewDoramaSeason('1');
    setNewDoramaTotalEp('16');
    setNewDoramaRating(5);
    setIsModalOpen(true);
  };

  const openEditModal = (dorama: Dorama) => {
    if (activeTab === 'home') return;
    setModalType(activeTab);
    setEditingDorama(dorama);
    setNewDoramaName(dorama.title);
    setNewDoramaSeason(dorama.season ? dorama.season.toString() : '1');
    setNewDoramaTotalEp(dorama.totalEpisodes ? dorama.totalEpisodes.toString() : '16');
    setNewDoramaRating(dorama.rating || 5);
    setIsModalOpen(true);
  };

  const saveDorama = async () => {
    if (!currentUser || !newDoramaName.trim()) return;

    let status: Dorama['status'] = 'Watching';
    if (modalType === 'favorites') status = 'Plan to Watch';
    if (modalType === 'completed') status = 'Completed';

    const season = parseInt(newDoramaSeason) || 1;
    const total = parseInt(newDoramaTotalEp) || 16;
    const rating = newDoramaRating;

    if (editingDorama) {
      const updated: Dorama = { ...editingDorama, title: newDoramaName, season, totalEpisodes: total, rating };
      setIsModalOpen(false);
      await handleUpdateDorama(updated);
      return;
    }

    const tempDorama: Dorama = {
      id: 'temp-' + Date.now(),
      title: newDoramaName,
      genre: 'Drama',
      thumbnail: '',
      status,
      episodesWatched: modalType === 'completed' ? total : 1,
      totalEpisodes: total,
      season,
      rating
    };

    setIsModalOpen(false);
    setCurrentUser(prev => {
      if (!prev) return null;
      const newState = { ...prev, [modalType]: [...prev[modalType], tempDorama] };
      handleUpdateUser(newState);
      return newState;
    });

    const createdDorama = await addDoramaToDB(currentUser.phoneNumber, modalType, tempDorama);
    if (createdDorama) {
      setToast({ message: 'Adicionado com sucesso!', type: 'success' });
      setCurrentUser(prev => {
        if (!prev) return null;
        const updatedList = prev[modalType].map(d => d.id === tempDorama.id ? createdDorama : d);
        const newState = { ...prev, [modalType]: updatedList };
        handleUpdateUser(newState);
        return newState;
      });
    } else {
      setToast({ message: 'Erro ao salvar no banco.', type: 'error' });
    }
  };

  const renderContent = () => {
    switch (activeTab) {
      case 'home':
        return (
          <Dashboard
            user={currentUser}
            onOpenCheckout={handleOpenCheckout}
            showPalette={showPalette}
            setShowPalette={setShowPalette}
            onUpdateUser={handleUpdateUser}
            syncTrigger={syncTrigger}
            onRefresh={() => handleRefreshSession(false)}
            onInstallPwa={handleInstallPwa}
            isPwaInstalled={isPwaInstalled}
          />
        );
      case 'watching':
        return (
          <Suspense fallback={null}>
            <DoramaList
              title="Assistindo Agora"
              doramas={currentUser.watching}
              type="watching"
              onAdd={() => openAddModal('watching')}
              onUpdate={handleUpdateDorama}
              onDelete={(id) => {
                setDoramaToDelete(id);
                setIsDeleteModalOpen(true);
              }}
              onEdit={openEditModal}
            />
          </Suspense>
        );
      case 'favorites':
        return (
          <Suspense fallback={null}>
            <DoramaList
              title="Meus Favoritos"
              doramas={currentUser.favorites}
              type="favorites"
              onAdd={() => openAddModal('favorites')}
              onUpdate={handleUpdateDorama}
              onDelete={(id) => {
                setDoramaToDelete(id);
                setIsDeleteModalOpen(true);
              }}
              onEdit={openEditModal}
            />
          </Suspense>
        );
      case 'completed':
        return (
          <Suspense fallback={null}>
            <DoramaList
              title="Doramas Finalizados"
              doramas={currentUser.completed}
              type="completed"
              onAdd={() => openAddModal('completed')}
              onUpdate={handleUpdateDorama}
              onDelete={(id) => {
                setDoramaToDelete(id);
                setIsDeleteModalOpen(true);
              }}
              onEdit={openEditModal}
            />
          </Suspense>
        );
      default:
        return null;
    }
  };

  const NavItem = ({ id, icon: Icon, label }: { id: 'home' | 'watching' | 'favorites' | 'completed'; icon: any; label: string }) => {
    const isActive = activeTab === id;
    return (
      <button
        onClick={() => setActiveTab(id)}
        className={`flex flex-col items-center justify-center w-full h-full relative transition-all duration-300 ${isActive ? '-translate-y-2' : ''}`}
      >
        <div className={`p-3 rounded-full transition-all duration-300 shadow-sm ${isActive ? 'bg-gradient-to-br from-pink-500 to-purple-600 text-white shadow-pink-200 shadow-lg scale-110' : 'text-gray-400 hover:text-gray-600 hover:bg-gray-50'}`}>
          <Icon className={`w-6 h-6 ${isActive ? 'fill-current' : ''}`} />
        </div>
        {isActive && <span className="absolute -bottom-4 text-xs font-bold text-pink-600 animate-fade-in tracking-tight">{label}</span>}
      </button>
    );
  };

  return (
    <div className="min-h-screen bg-gray-50 max-w-lg mx-auto shadow-2xl relative overflow-hidden flex flex-col font-sans">
      {toast && <Toast message={toast.message} type={toast.type} onClose={() => setToast(null)} />}
      <div className="bg-white/95 backdrop-blur-md p-4 shadow-sm flex justify-between items-center z-30 sticky top-0 border-b border-gray-100 shrink-0">
        <div className="flex flex-col">
          <h1 className="text-2xl font-black text-gray-900 tracking-tight flex items-center gap-1 font-sans">
            EuDorama <Sparkles className="w-4 h-4 text-pink-500 fill-pink-500" />
          </h1>
          <span className="text-xs text-gray-400 font-bold uppercase tracking-widest -mt-1 ml-0.5">Clube Exclusivo</span>
        </div>
        <div className="flex items-center gap-2">
          <button onClick={() => setShowPalette(!showPalette)} className={`flex items-center gap-1 px-3 py-2 rounded-xl text-sm font-bold transition-all border active:scale-95 ${showPalette ? 'bg-pink-100 text-pink-600 border-pink-200' : 'bg-gray-50 hover:bg-gray-100 text-gray-600 border-gray-200'}`}>
            <Palette className="w-4 h-4" /> <span className="hidden sm:inline">Personalizar</span>
          </button>
          <button onClick={handleLogout} className="flex items-center gap-1 px-3 py-2 bg-red-50 hover:bg-red-100 text-red-600 rounded-xl text-sm font-bold transition-all border border-red-100 active:scale-95">
            <LogOut className="w-4 h-4" /> <span className="hidden sm:inline">Sair</span>
          </button>
        </div>
      </div>

      <main className="flex-1 relative overflow-hidden pb-28">
        <div className="h-full overflow-y-auto scrollbar-hide">{renderContent()}</div>
      </main>

      {showNameModal && <NameModal user={currentUser} onNameSaved={handleNameSaved} />}
      {isCheckoutOpen && (
        <Suspense fallback={null}>
          <CheckoutModal
            onClose={() => setIsCheckoutOpen(false)}
            user={currentUser}
            type={checkoutType}
            targetService={checkoutTargetService || undefined}
          />
        </Suspense>
      )}

      {!isCheckoutOpen && !showNameModal && (
        <div className="fixed bottom-28 right-4 z-40 flex flex-col gap-4 items-center pointer-events-none">
          <div className="pointer-events-auto flex flex-col gap-4 items-end">
            <div className="relative group">
              <div className="absolute right-full mr-3 top-1/2 -translate-y-1/2 bg-white px-3 py-1.5 rounded-xl text-xs font-bold shadow-md text-gray-700 opacity-0 group-hover:opacity-100 transition-opacity whitespace-nowrap">
                Apoiar Plataforma
              </div>
              <button onClick={() => handleOpenCheckout('gift')} className="w-14 h-14 bg-gradient-to-br from-red-500 to-red-600 hover:from-red-600 hover:to-red-700 text-white rounded-full shadow-xl flex items-center justify-center transition-transform hover:scale-110 border-4 border-white">
                <Gift className="w-7 h-7" />
              </button>
            </div>
            <div className="relative group">
              <div className="absolute right-full mr-3 top-1/2 -translate-y-1/2 bg-white px-3 py-1.5 rounded-xl text-xs font-bold shadow-md text-gray-700 opacity-0 group-hover:opacity-100 transition-opacity whitespace-nowrap">
                Suporte Técnico
              </div>
              <a href="https://wa.me/558894875029?text=Ol%C3%A1!%20Preciso%20de%20ajuda%20com%20o%20Cliente%20EuDorama." target="_blank" rel="noopener noreferrer" className="w-14 h-14 bg-gradient-to-br from-green-400 to-green-600 hover:from-green-500 hover:to-green-700 text-white rounded-full shadow-xl flex items-center justify-center transition-transform hover:scale-110 border-4 border-white">
                <MessageCircle className="w-7 h-7" />
              </a>
            </div>
          </div>
        </div>
      )}

      {isModalOpen && (
        <div className="fixed inset-0 bg-black bg-opacity-60 flex items-center justify-center z-50 p-4 backdrop-blur-sm">
          <div className="bg-white rounded-3xl p-6 w-full max-w-sm shadow-2xl animate-fade-in-up">
            <div className="flex justify-between items-center mb-6">
              <h3 className="text-xl font-bold text-gray-900">{getModalTitle()}</h3>
              <button onClick={() => setIsModalOpen(false)} className="p-2 bg-gray-100 rounded-full"><X className="w-5 h-5 text-gray-500" /></button>
            </div>
            <div className="space-y-4">
              <div>
                <label className="block text-sm font-bold text-gray-700 mb-1">Nome do Dorama</label>
                <input autoFocus className="w-full bg-white text-gray-900 border-2 border-gray-300 rounded-xl p-3 text-base focus:border-primary-500 outline-none" placeholder="Nome..." value={newDoramaName} onChange={(e) => setNewDoramaName(e.target.value)} />
              </div>
              {(modalType === 'watching' || modalType === 'completed') && editingDorama && (
                <div className="grid grid-cols-2 gap-4">
                  <div>
                    <label className="block text-sm font-bold text-gray-700 mb-1">Temporada</label>
                    <input type="number" className="w-full bg-white text-gray-900 border-2 border-gray-300 rounded-xl p-3 text-base text-center outline-none" value={newDoramaSeason} onChange={(e) => setNewDoramaSeason(e.target.value)} min="1" />
                  </div>
                  <div>
                    <label className="block text-sm font-bold text-gray-700 mb-1">Total Ep.</label>
                    <input type="number" className="w-full bg-white text-gray-900 border-2 border-gray-300 rounded-xl p-3 text-base text-center outline-none" value={newDoramaTotalEp} onChange={(e) => setNewDoramaTotalEp(e.target.value)} min="1" max="999" />
                  </div>
                </div>
              )}
              {modalType === 'favorites' && (
                <div className="text-center">
                  <label className="block text-sm font-bold text-gray-700 mb-2">Avaliação</label>
                  <div className="flex justify-center gap-2">
                    {[1, 2, 3, 4, 5].map((star) => (
                      <button key={star} onClick={() => setNewDoramaRating(star)} className="p-1 transform hover:scale-110 transition-transform">
                        <Heart className={`w-8 h-8 ${star <= newDoramaRating ? 'text-red-500 fill-red-500' : 'text-gray-300'}`} />
                      </button>
                    ))}
                  </div>
                </div>
              )}
              <button onClick={saveDorama} className="w-full bg-primary-600 text-white font-bold text-base py-3.5 rounded-xl hover:bg-primary-700 transition-colors shadow-lg mt-2">
                {editingDorama ? 'Salvar' : 'Adicionar'}
              </button>
            </div>
          </div>
        </div>
      )}

      {isDeleteModalOpen && (
        <div className="fixed inset-0 bg-black bg-opacity-70 flex items-center justify-center z-[100] p-4 backdrop-blur-sm">
          <div className="bg-white rounded-2xl p-6 w-full max-w-sm shadow-2xl animate-bounce-in border-t-8 border-red-500">
            <div className="flex flex-col items-center text-center space-y-4">
              <div className="bg-red-100 p-4 rounded-full"><AlertTriangle className="w-10 h-10 text-red-600" /></div>
              <h3 className="text-xl font-extrabold text-gray-900">Tem certeza?</h3>
              <p className="text-gray-600 text-sm">Essa ação não pode ser desfeita.</p>
              <div className="flex gap-3 w-full pt-2">
                <button onClick={() => setIsDeleteModalOpen(false)} className="flex-1 bg-gray-200 text-gray-800 font-bold py-3 rounded-xl">Cancelar</button>
                <button onClick={handleConfirmDelete} disabled={isDeleting} className="flex-1 bg-red-600 text-white font-bold py-3 rounded-xl">{isDeleting ? '...' : 'Excluir'}</button>
              </div>
            </div>
          </div>
        </div>
      )}

      <div className="fixed bottom-6 inset-x-0 z-40 px-4 flex justify-center pointer-events-none">
        <nav className="bg-white/90 backdrop-blur-lg border border-white/50 rounded-[2rem] shadow-2xl p-2 flex justify-between items-center w-full max-w-sm pointer-events-auto ring-1 ring-black/5">
          <NavItem id="home" icon={Home} label="Início" />
          <NavItem id="watching" icon={Tv2} label="Vendo" />
          <NavItem id="favorites" icon={Heart} label="Amei" />
          <NavItem id="completed" icon={CheckCircle2} label="Fim" />
        </nav>
      </div>

    </div>
  );
};

export default App;
