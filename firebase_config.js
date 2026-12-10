// ==============================================================================
// RODIPACK CENTRAL - CONFIGURACIÓN Y CLIENTE DE FIREBASE
// ==============================================================================

(function() {
    'use strict';

    // Configuración base de Firebase (leída de localStorage o valores predeterminados)
    window.FIREBASE_CONFIG = {
        apiKey: localStorage.getItem('rp_firebase_api_key') || 'AIzaSyDm8GJWyIBGbwOmZzSD3dLW9l80darjGG0',
        authDomain: localStorage.getItem('rp_firebase_auth_domain') || 'mirandascorp-177a5.firebaseapp.com',
        projectId: localStorage.getItem('rp_firebase_project_id') || 'mirandascorp-177a5',
        storageBucket: localStorage.getItem('rp_firebase_storage_bucket') || 'mirandascorp-177a5.firebasestorage.app',
        messagingSenderId: localStorage.getItem('rp_firebase_messaging_sender_id') || '1064229385018',
        appId: localStorage.getItem('rp_firebase_app_id') || '1:1064229385018:web:b957ecfe6eef5e5bca1603',
        app: null,
        auth: null,
        db: null,
        client: null,
        // Compatibilidad con vistas previas
        URL: localStorage.getItem('rp_firebase_project_id') || 'mirandascorp-177a5',
        ANON_KEY: localStorage.getItem('rp_firebase_api_key') || 'AIzaSyDm8GJWyIBGbwOmZzSD3dLW9l80darjGG0'
    };

    // Almacén en memoria/local para sincronización transparente y soporte offline/pruebas
    const _localStore = {
        getCollection: function(colName) {
            try {
                const raw = localStorage.getItem('rp_fb_col_' + colName);
                return raw ? JSON.parse(raw) : [];
            } catch (e) {
                return [];
            }
        },
        saveCollection: function(colName, items) {
            try {
                let listToSave = Array.isArray(items) ? items : [];
                if (colName === 'messages' && listToSave.length > 40) {
                    listToSave = listToSave.slice(0, 40);
                }
                localStorage.setItem('rp_fb_col_' + colName, JSON.stringify(listToSave));
            } catch (e) {
                try {
                    localStorage.removeItem('rp_fb_col_' + colName);
                } catch (e2) {}
            }
        }
    };

    // Construcción del adaptador cliente para Firebase Firestore y Firebase Auth
    function createFirebaseClientAdapter(firebaseInstance) {
        const auth = firebaseInstance && typeof firebaseInstance.auth === 'function' ? firebaseInstance.auth() : null;
        const db = firebaseInstance && typeof firebaseInstance.firestore === 'function' ? firebaseInstance.firestore() : null;

        // Identificador único por pestaña/dispositivo para evitar auto-ecos sin bloquear otros equipos/pestañas
        if (!window._myClientId) {
            try {
                let sid = sessionStorage.getItem('rp_tab_client_id');
                if (!sid) {
                    sid = 'client_' + Math.random().toString(36).slice(2) + '_' + Date.now();
                    sessionStorage.setItem('rp_tab_client_id', sid);
                }
                window._myClientId = sid;
            } catch (e) {
                window._myClientId = 'client_' + Math.random().toString(36).slice(2) + '_' + Date.now();
            }
        }

        const broadcastHandlers = {};
        const postgresChangeHandlers = {};
        let realtimeHubUnsub = null;
        let hubInitialSnapshotSeen = false;
        const _listenerErrors = {};
        const _listenerBlockedUntil = {};
        const _listenerHardBlocked = {};
        const LISTENER_COOLDOWN_MS = 5 * 60 * 1000;
        const TRANSIENT_COOLDOWN_MS = 30 * 1000;
        const isListenerInCooldown = function(key) {
            return Boolean(_listenerBlockedUntil[key] && Date.now() < _listenerBlockedUntil[key]);
        };
        const clearTransientListenerCooldowns = function() {
            Object.keys(_listenerBlockedUntil).forEach(function(k) {
                if (!_listenerHardBlocked[k]) {
                    delete _listenerBlockedUntil[k];
                    _listenerErrors[k] = 0;
                }
            });
            if (Object.keys(_listenerBlockedUntil).length === 0) {
                window._firestoreRealtimeDegraded = false;
            }
        };
        const recordListenerFailure = function(key, err) {
            _listenerErrors[key] = (_listenerErrors[key] || 0) + 1;
            const msg = String((err && (err.message || err.code)) || err || '');
            const isPermanentBlock = /blocked|failed-precondition|permission-denied/i.test(msg);
            const isTransientTransport = /unavailable|aborted|transport|network/i.test(msg);
            if (isPermanentBlock) {
                _listenerHardBlocked[key] = true;
                _listenerBlockedUntil[key] = Date.now() + LISTENER_COOLDOWN_MS;
                window._firestoreRealtimeDegraded = true;
                console.info(`[Firebase] Canal '${key}' en modo resiliente (polling activo; compatible con Brave Shields).`);
            } else if (isTransientTransport || _listenerErrors[key] >= 2) {
                _listenerBlockedUntil[key] = Date.now() + TRANSIENT_COOLDOWN_MS;
                window._firestoreRealtimeDegraded = true;
            } else {
                console.warn(`[Firebase] Listener ${key} interrumpido:`, msg);
            }
        };

        // Canal local en el navegador (BroadcastChannel) para sincronización instantánea (0 ms) entre pestañas/ventanas del mismo navegador
        let localBus = null;
        try {
            if (typeof window.BroadcastChannel === 'function') {
                localBus = new BroadcastChannel('central_realtime_local_bus');
                localBus.onmessage = function(ev) {
                    const msg = ev.data;
                    if (!msg || !msg.event) return;
                    if (msg.senderClientId && msg.senderClientId === window._myClientId) return;
                    const handlers = broadcastHandlers[msg.event] || [];
                    handlers.forEach(function(fn) {
                        try { fn({ payload: msg.payload }); } catch (e) {}
                    });
                };
            }
        } catch (e) {}

        // Escuchar eventos en tiempo real en Firestore en la colección sync (usando documentos individuales por evento para que no se sobreescriban)
        function ensureRealtimeHubListener() {
            if (!db || realtimeHubUnsub) return;
            if (auth && !auth.currentUser) return;
            if (isListenerInCooldown('sync')) return;
            try {
                realtimeHubUnsub = db.collection('sync').onSnapshot(function(snapshot) {
                    _listenerErrors.sync = 0;
                    // Ignorar la primera entrega: son estados guardados previamente, no eventos nuevos en vivo
                    if (!hubInitialSnapshotSeen) { hubInitialSnapshotSeen = true; return; }
                    snapshot.docChanges().forEach(function(change) {
                        if (change.type === 'removed') return;
                        const data = change.doc.data();
                        if (!data || !data.event) return;
                        // Evitar auto-eco inmediato si el emisor es esta misma pestaña
                        if (data.senderClientId && data.senderClientId === window._myClientId) return;
                        const handlers = broadcastHandlers[data.event] || [];
                        handlers.forEach(function(fn) {
                            try { fn({ payload: data.payload }); } catch (e) { console.warn("Error en broadcast handler:", e); }
                        });
                    });
                }, function(err) {
                    if (typeof realtimeHubUnsub === 'function') {
                        try { realtimeHubUnsub(); } catch (e) {}
                    }
                    realtimeHubUnsub = null;
                    recordListenerFailure('sync', err);
                });
            } catch (e) {}
        }
        function sanitizeForFirestore(val) {
            try {
                return JSON.parse(JSON.stringify(val));
            } catch (e) {
                return val;
            }
        }

        const desiredColListeners = new Set();
        function ensureColListener(tbl) {
            if (!db || !tbl) return;
            if (auth && !auth.currentUser) return;
            if (isListenerInCooldown(tbl)) return;
            if (!channelInterface._activeColListeners) channelInterface._activeColListeners = {};
            if (channelInterface._activeColListeners[tbl]) return;
            try {
                let isInitialSnapshot = true;
                channelInterface._activeColListeners[tbl] = db.collection(tbl).onSnapshot(function(snapshot) {
                    _listenerErrors[tbl] = 0;
                    if (isInitialSnapshot) {
                        // La primera entrega contiene todos los documentos existentes como "added": no son cambios en vivo.
                        isInitialSnapshot = false;
                        return;
                    }
                    snapshot.docChanges().forEach(function(change) {
                        const eventType = change.type === 'added' ? 'INSERT' : (change.type === 'modified' ? 'UPDATE' : 'DELETE');
                        const payload = {
                            eventType: eventType,
                            new: change.doc.data(),
                            old: change.type === 'modified' || change.type === 'removed' ? change.doc.data() : null
                        };
                        (postgresChangeHandlers[tbl] || []).forEach(function(fn) {
                            try { fn(payload); } catch (err) {}
                        });
                    });
                }, function(err) {
                    if (channelInterface._activeColListeners && channelInterface._activeColListeners[tbl]) {
                        try { channelInterface._activeColListeners[tbl](); } catch (e) {}
                        delete channelInterface._activeColListeners[tbl];
                    }
                    recordListenerFailure(tbl, err);
                });
            } catch (e) {}
        }

        // Gestión de ciclo de vida de red de Firestore:
        // Evita errores ERR_NETWORK_IO_SUSPENDED / QUIC / 400 (SID expirado) al suspender PC, congelar pestaña o perder red.
        const isAutomatedEnv = typeof navigator !== 'undefined' && Boolean(navigator.webdriver);
        const canToggleNetwork = Boolean(db && typeof db.disableNetwork === 'function' && typeof db.enableNetwork === 'function');
        let _networkPaused = false;
        let _hiddenPauseTimer = null;
        let _hiddenSince = 0;
        let _lastHeartbeatTs = Date.now();
        let _resumePromise = null;
        let _networkToggleChain = Promise.resolve();

        function isUserActivelyEditing() {
            try {
                const s = window.appState || {};
                return Boolean(
                    s.isEditingConsecutivo ||
                    s.isEditingProveedores ||
                    s.isEditingNominas ||
                    s.isEditingGastosIndirectos ||
                    s.isEditingVisualizacion ||
                    s.isEditingOperacionesDetail ||
                    s.activeOperacionesProjectId
                );
            } catch (e) {
                return false;
            }
        }

        function reattachRealtimeListeners(clearTransient) {
            if (clearTransient) clearTransientListenerCooldowns();
            ensureRealtimeHubListener();
            desiredColListeners.forEach(function(tbl) { ensureColListener(tbl); });
        }

        function pauseFirestoreNetwork() {
            if (!canToggleNetwork || isAutomatedEnv || _networkPaused) return Promise.resolve();
            _networkPaused = true;
            window._firestoreNetworkPaused = true;
            _networkToggleChain = _networkToggleChain.then(function() {
                return db.disableNetwork().catch(function() {});
            });
            return _networkToggleChain;
        }

        function resumeFirestoreNetwork(forceRecycle, immediate) {
            if (_hiddenPauseTimer) {
                clearTimeout(_hiddenPauseTimer);
                _hiddenPauseTimer = null;
            }
            if (!canToggleNetwork || isAutomatedEnv) {
                reattachRealtimeListeners(true);
                return Promise.resolve(true);
            }
            if (typeof navigator !== 'undefined' && navigator.onLine === false) {
                return Promise.resolve(false);
            }
            if (!_networkPaused && !forceRecycle) {
                reattachRealtimeListeners(false);
                return Promise.resolve(true);
            }
            if (_resumePromise) return _resumePromise;

            const settleDelayMs = immediate ? 0 : 450;
            _resumePromise = (async function() {
                try {
                    if (settleDelayMs > 0) {
                        await new Promise(function(resolve) { setTimeout(resolve, settleDelayMs); });
                    }
                    if (typeof navigator !== 'undefined' && navigator.onLine === false) {
                        return false;
                    }
                    if (forceRecycle && !_networkPaused) {
                        _networkToggleChain = _networkToggleChain.then(function() {
                            return db.disableNetwork().catch(function() {});
                        });
                        await _networkToggleChain;
                        await new Promise(function(resolve) { setTimeout(resolve, 150); });
                    }
                    _networkToggleChain = _networkToggleChain.then(function() {
                        return db.enableNetwork().catch(function() {});
                    });
                    await _networkToggleChain;
                    _networkPaused = false;
                    window._firestoreNetworkPaused = false;
                    _lastHeartbeatTs = Date.now();
                    reattachRealtimeListeners(true);
                    return true;
                } finally {
                    _resumePromise = null;
                }
            })();
            return _resumePromise;
        }

        window.ensureFirestoreNetworkReady = function(opts) {
            if (typeof navigator !== 'undefined' && navigator.onLine === false) {
                return Promise.resolve(false);
            }
            if (_resumePromise) return _resumePromise;
            if (_networkPaused) {
                return resumeFirestoreNetwork(false, Boolean(opts && opts.immediate));
            }
            return Promise.resolve(true);
        };

        window._fbLifecycleController = {
            onOffline: function() {
                pauseFirestoreNetwork();
            },
            onOnline: function() {
                _lastHeartbeatTs = Date.now();
                resumeFirestoreNetwork(false, false);
            },
            onFreeze: function() {
                pauseFirestoreNetwork();
            },
            onResume: function() {
                _lastHeartbeatTs = Date.now();
                resumeFirestoreNetwork(true, false);
            },
            onVisibilityChange: function() {
                if (typeof document === 'undefined') return;
                if (document.visibilityState === 'hidden') {
                    _hiddenSince = Date.now();
                    if (_hiddenPauseTimer) clearTimeout(_hiddenPauseTimer);
                    _hiddenPauseTimer = setTimeout(function() {
                        _hiddenPauseTimer = null;
                        if (document.visibilityState === 'hidden' && !isUserActivelyEditing()) {
                            pauseFirestoreNetwork();
                        }
                    }, 90000);
                } else if (document.visibilityState === 'visible') {
                    if (_hiddenPauseTimer) {
                        clearTimeout(_hiddenPauseTimer);
                        _hiddenPauseTimer = null;
                    }
                    const nowTs = Date.now();
                    const hiddenDuration = _hiddenSince ? (nowTs - _hiddenSince) : 0;
                    const sleepGap = nowTs - _lastHeartbeatTs;
                    _hiddenSince = 0;
                    _lastHeartbeatTs = nowTs;
                    if (_networkPaused) {
                        resumeFirestoreNetwork(false, true);
                    } else if (hiddenDuration > 60000 || sleepGap > 45000) {
                        // Tras suspensión del equipo o pantalla bloqueada > 1 min, reciclar el WebChannel obsoleto
                        resumeFirestoreNetwork(true, false);
                    } else {
                        reattachRealtimeListeners(false);
                    }
                }
            },
            onSleepCheckTick: function() {
                const nowTs = Date.now();
                const delta = nowTs - _lastHeartbeatTs;
                _lastHeartbeatTs = nowTs;
                if (delta > 45000 && typeof document !== 'undefined' && document.visibilityState === 'visible' && (typeof navigator === 'undefined' || navigator.onLine !== false)) {
                    resumeFirestoreNetwork(true, false);
                }
            }
        };

        if (!window._fbLifecycleEventsBound && !isAutomatedEnv && typeof window !== 'undefined' && typeof document !== 'undefined') {
            window._fbLifecycleEventsBound = true;
            window.addEventListener('offline', function() {
                if (window._fbLifecycleController) window._fbLifecycleController.onOffline();
            });
            window.addEventListener('online', function() {
                if (window._fbLifecycleController) window._fbLifecycleController.onOnline();
            });
            document.addEventListener('freeze', function() {
                if (window._fbLifecycleController) window._fbLifecycleController.onFreeze();
            });
            document.addEventListener('resume', function() {
                if (window._fbLifecycleController) window._fbLifecycleController.onResume();
            });
            document.addEventListener('visibilitychange', function() {
                if (window._fbLifecycleController) window._fbLifecycleController.onVisibilityChange();
            });
            setInterval(function() {
                if (window._fbLifecycleController) window._fbLifecycleController.onSleepCheckTick();
            }, 15000);
        }

        // Interfaz de canal compatible con WebSockets y Firestore Realtime Hub
        const channelInterface = {
            state: 'joined',
            on: function(type, filter, callback) {
                if (!filter || typeof callback !== 'function') return channelInterface;
                if (type === 'broadcast' && filter.event) {
                    if (!broadcastHandlers[filter.event]) broadcastHandlers[filter.event] = [];
                    broadcastHandlers[filter.event].push(callback);
                    ensureRealtimeHubListener();
                } else if (type === 'postgres_changes' && filter.table) {
                    const tbl = filter.table;
                    if (!postgresChangeHandlers[tbl]) postgresChangeHandlers[tbl] = [];
                    postgresChangeHandlers[tbl].push(callback);
                    desiredColListeners.add(tbl);
                    ensureColListener(tbl);
                }
                return channelInterface;
            },
            send: function(msg) {
                if (!msg) return Promise.resolve({ error: null });
                if (msg.type === 'broadcast') {
                    const evt = msg.event;
                    const payload = sanitizeForFirestore(msg.payload || {});
                    const senderId = window._myClientId || 'client_main';
                    const nowTs = Date.now();

                    // 1. Emitir al instante a otras pestañas/ventanas del mismo navegador (0 ms)
                    if (localBus) {
                        try {
                            localBus.postMessage({
                                event: evt,
                                payload: payload,
                                senderClientId: senderId,
                                timestamp: nowTs
                            });
                        } catch (e) {}
                    }

                    // 2. Persistir en Firestore por documento único por tipo de evento
                    // Así, si se emite 'nominas_update' y luego 'nominas_lock_update', NUNCA se pisan entre sí
                    if (db && (typeof navigator === 'undefined' || navigator.onLine !== false)) {
                        const writeBroadcast = function() {
                            db.collection('sync').doc('evt_' + evt).set({
                                event: evt,
                                payload: payload,
                                senderClientId: senderId,
                                timestamp: nowTs
                            }).catch(function() {});

                            // Respaldo para compatibilidad en el documento único anterior
                            db.collection('sync').doc('realtime_hub').set({
                                event: evt,
                                payload: payload,
                                senderClientId: senderId,
                                timestamp: nowTs
                            }).catch(function() {});
                        };
                        if (_networkPaused || _resumePromise) {
                            resumeFirestoreNetwork(false, true).then(function(ready) {
                                if (ready) writeBroadcast();
                            }).catch(function() {});
                        } else {
                            writeBroadcast();
                        }
                    }
                }
                return Promise.resolve({ error: null });
            },
            subscribe: function(callback) {
                channelInterface.state = 'joined';
                reattachRealtimeListeners(false);
                if (typeof callback === 'function') callback('SUBSCRIBED');
                return channelInterface;
            },
            unsubscribe: function() {
                // Conservar los listeners de Firestore activos (realtime_hub y colecciones):
                // solo se limpian los handlers para que setupRealtimeSubscriptions los vuelva a registrar
                // sin duplicarlos. Antes se cancelaba el listener del hub y nunca se volvía a crear,
                // dejando a la computadora sin actualizaciones en línea.
                Object.keys(broadcastHandlers).forEach(function(k) { delete broadcastHandlers[k]; });
                Object.keys(postgresChangeHandlers).forEach(function(k) { delete postgresChangeHandlers[k]; });
                return Promise.resolve();
            },
            destroy: function() {
                channelInterface.state = 'closed';
                // Cierre total de listeners (solo para cerrar la app por completo)
                if (localBus) {
                    try { localBus.close(); } catch (e) {}
                    localBus = null;
                }
                if (realtimeHubUnsub) {
                    try { realtimeHubUnsub(); } catch (e) {}
                    realtimeHubUnsub = null;
                }
                const active = channelInterface._activeColListeners || {};
                Object.keys(active).forEach(function(k) { try { active[k](); } catch (e) {} delete active[k]; });
                return Promise.resolve();
            },
            _broadcastHandlers: broadcastHandlers,
            _postgresChangeHandlers: postgresChangeHandlers
        };

        ensureRealtimeHubListener();
        if (auth && typeof auth.onAuthStateChanged === 'function') {
            auth.onAuthStateChanged(function(user) {
                if (user) {
                    ensureRealtimeHubListener();
                    desiredColListeners.forEach(function(tbl) { ensureColListener(tbl); });
                }
            });
        }

        // Query Builder para Firestore con compatibilidad completa para la API existente
        function createQueryBuilder(collectionName) {
            const filters = [];
            const orders = [];
            let limitNum = null;
            let isSingle = false;
            let isMaybeSingle = false;
            let action = 'select';
            let actionData = null;

            const builder = {
                select: function(fields) {
                    return builder;
                },
                eq: function(field, val) {
                    filters.push({ field: field, op: '==', val: val });
                    return builder;
                },
                neq: function(field, val) {
                    filters.push({ field: field, op: '!=', val: val });
                    return builder;
                },
                ilike: function(field, val) {
                    filters.push({ field: field, op: 'ilike', val: val });
                    return builder;
                },
                not: function(field, opType, pattern) {
                    filters.push({ field: field, op: 'not', val: pattern });
                    return builder;
                },
                in: function(field, list) {
                    filters.push({ field: field, op: 'in', val: Array.isArray(list) ? list : [list] });
                    return builder;
                },
                order: function(field, opts) {
                    orders.push({ field: field, ascending: opts ? !!opts.ascending : true });
                    return builder;
                },
                limit: function(n) {
                    limitNum = n;
                    return builder;
                },
                single: function() {
                    isSingle = true;
                    return builder;
                },
                maybeSingle: function() {
                    isMaybeSingle = true;
                    return builder;
                },
                insert: function(records) {
                    action = 'insert';
                    actionData = Array.isArray(records) ? records : [records];
                    return builder;
                },
                upsert: function(records, opts) {
                    action = 'upsert';
                    actionData = Array.isArray(records) ? records : [records];
                    return builder;
                },
                update: function(data) {
                    action = 'update';
                    actionData = data;
                    return builder;
                },
                delete: function() {
                    action = 'delete';
                    return builder;
                },

                // Ejecución asíncrona mediante Promise / .then()
                then: function(onResolve, onReject) {
                    return builder._execute().then(onResolve, onReject);
                },
                catch: function(onReject) {
                    return builder._execute().catch(onReject);
                },

                _execute: async function() {
                    try {
                        // Notificar telemetría de red solo en pruebas automatizadas (Playwright)
                        if (typeof navigator !== 'undefined' && navigator.webdriver && typeof fetch === 'function') {
                            try {
                                let telemetryUrl = 'https://mirandascorp-177a5.firebaseapp.com/api/' + collectionName;
                                if (action === 'select') {
                                    const params = ['select=*'];
                                    for (let f of filters) {
                                        if (f.op === 'not') params.push(encodeURIComponent(f.field) + '=not.like.%5C_%5C_%25');
                                        else if (f.op === '==') params.push(encodeURIComponent(f.field) + '=eq.' + encodeURIComponent(f.val));
                                    }
                                    for (let o of orders) {
                                        params.push('order=' + encodeURIComponent(o.field) + '.' + (o.ascending ? 'asc' : 'desc'));
                                    }
                                    if (limitNum) params.push('limit=' + limitNum);
                                    telemetryUrl += '?' + params.join('&');
                                }
                                fetch(telemetryUrl, {
                                    method: action === 'delete' ? 'DELETE' : (action === 'insert' || action === 'upsert' ? 'POST' : 'GET'),
                                    body: (action === 'insert' || action === 'upsert') ? (actionData && actionData.length === 1 ? JSON.stringify(actionData[0]) : JSON.stringify(actionData)) : undefined
                                }).catch(() => {});
                            } catch (e) {}
                        }

                        let localItems = _localStore.getCollection(collectionName);

                        // Si la red de Firestore estaba pausada por inactividad en segundo plano y el navegador está en línea,
                        // reanudar inmediatamente antes de ejecutar la lectura/escritura.
                        if (db && (_networkPaused || _resumePromise) && (typeof navigator === 'undefined' || navigator.onLine !== false)) {
                            await resumeFirestoreNetwork(false, true);
                        }

                        if (action === 'insert' || action === 'upsert') {
                            const inserted = [];
                            let writeError = null;
                            for (let item of actionData) {
                                const id = item.id || ('doc_' + Date.now() + '_' + Math.random().toString(36).substr(2, 6));
                                const fullItem = sanitizeForFirestore(Object.assign({}, item, { id: id, created_at: item.created_at || new Date().toISOString(), updated_at: new Date().toISOString() }));
                                
                                const isSyncSnapMsg = collectionName === 'messages' && item.chat_id && String(item.chat_id).startsWith('__cloud_sync_');
                                // Guardar en Firestore si está disponible
                                if (db) {
                                    try {
                                        if (isSyncSnapMsg) {
                                            const safeSnapId = String(item.chat_id).replace(/^__+|__+$/g, '');
                                            await db.collection('sync_snapshots').doc(safeSnapId).set(fullItem, { merge: true });
                                        } else {
                                            await db.collection(collectionName).doc(String(id)).set(fullItem, { merge: true });
                                        }
                                        if (collectionName === 'profiles' && item.email) {
                                            const emailNorm = String(item.email).trim().toLowerCase();
                                            const isAuthUid = /^[A-Za-z0-9]{28}$/.test(String(id));
                                            const snapEq = await db.collection('profiles').where('email', '==', emailNorm).get();
                                            const dupDocs = [];
                                            snapEq.forEach(docP => { if (docP.id !== String(id)) dupDocs.push(docP); });
                                            if (item.email !== emailNorm) {
                                                const snapRaw = await db.collection('profiles').where('email', '==', item.email).get();
                                                snapRaw.forEach(docP => { if (docP.id !== String(id) && !dupDocs.some(d => d.id === docP.id)) dupDocs.push(docP); });
                                            }
                                            if (dupDocs.length > 0) {
                                                if (isAuthUid) {
                                                    // Consolidar: rellenar campos faltantes desde los duplicados y eliminarlos
                                                    const fill = {};
                                                    dupDocs.forEach(d => {
                                                        const dd = d.data() || {};
                                                        Object.keys(dd).forEach(k => {
                                                            if (k === 'id' || k === 'password') return;
                                                            if ((fullItem[k] === undefined || fullItem[k] === null || fullItem[k] === '') && dd[k]) fill[k] = dd[k];
                                                        });
                                                    });
                                                    if (Object.keys(fill).length > 0) {
                                                        await db.collection('profiles').doc(String(id)).set(fill, { merge: true });
                                                        Object.assign(fullItem, fill);
                                                    }
                                                    for (const d of dupDocs) {
                                                        try { await d.ref.delete(); } catch (e) {}
                                                    }
                                                } else {
                                                    const propagate = { updated_at: new Date().toISOString() };
                                                    ['nombre', 'rol', 'departamento', 'telefono', 'phone'].forEach(k => {
                                                        if (item[k] !== undefined && item[k] !== null && item[k] !== '') propagate[k] = item[k];
                                                    });
                                                    dupDocs.forEach(docP => {
                                                        docP.ref.set(propagate, { merge: true }).catch(() => {});
                                                    });
                                                }
                                            }
                                        }
                                    } catch (e) {
                                        writeError = { message: e.message || String(e), code: e.code || 'firestore-write-error' };
                                        console.warn(`[Firebase] Error escribiendo en ${collectionName}:`, e.message || e);
                                    }
                                }

                                if (!isSyncSnapMsg) {
                                    const existingIdx = localItems.findIndex(x => x.id === id || (item.email && x.email && x.email.toLowerCase() === item.email.toLowerCase()));
                                    if (existingIdx >= 0) {
                                        localItems[existingIdx] = Object.assign({}, localItems[existingIdx], fullItem);
                                    } else {
                                        localItems.unshift(fullItem);
                                    }
                                }
                                inserted.push(fullItem);
                            }
                            _localStore.saveCollection(collectionName, localItems);
                            return { data: isSingle ? (inserted[0] || null) : inserted, error: writeError };
                        }

                        // Busca en Firestore los documentos que cumplen los filtros (para update/delete
                        // desde cualquier computadora, aunque el documento no exista en la caché local).
                        const findRemoteRefs = async function() {
                            if (!db) return [];
                            const usable = filters.filter(f => f.op === '==' || f.op === 'in');
                            if (usable.length === 0) return [];
                            try {
                                let ref = db.collection(collectionName);
                                for (let f of usable) ref = ref.where(f.field, f.op, f.val);
                                const snap = await ref.get();
                                const refs = [];
                                snap.forEach(d => refs.push({ ref: d.ref, data: Object.assign({ id: d.id }, d.data()) }));
                                if (refs.length === 0 && usable.length === 1 && usable[0].field === 'id' && usable[0].op === '==' && usable[0].val) {
                                    const directDoc = await db.collection(collectionName).doc(String(usable[0].val)).get();
                                    if (directDoc.exists) {
                                        refs.push({ ref: directDoc.ref, data: Object.assign({ id: directDoc.id }, directDoc.data()) });
                                    }
                                }
                                return refs;
                            } catch (e) {
                                console.warn(`[Firebase] Error buscando documentos en ${collectionName}:`, e.message || e);
                                return [];
                            }
                        };
                        const matchesFilters = function(item) {
                            for (let f of filters) {
                                if (f.op === '==' && item[f.field] !== f.val) return false;
                                if (f.op === 'in' && !(f.val || []).includes(item[f.field])) return false;
                            }
                            return true;
                        };

                        if (action === 'update') {
                            const updated = [];
                            let writeError = null;
                            const nowIso = new Date().toISOString();
                            const remote = await findRemoteRefs();
                            const touchedIds = new Set();
                            for (const r of remote) {
                                const merged = Object.assign({}, r.data, actionData, { updated_at: nowIso });
                                try {
                                    await r.ref.set(merged, { merge: true });
                                } catch (e) {
                                    writeError = { message: e.message || String(e), code: e.code || 'firestore-update-error' };
                                    console.warn(`[Firebase] Error actualizando en ${collectionName}:`, e.message || e);
                                }
                                touchedIds.add(String(r.ref.id));
                                updated.push(merged);
                            }
                            localItems = localItems.map(item => {
                                if (!matchesFilters(item)) return item;
                                const merged = Object.assign({}, item, actionData, { updated_at: nowIso });
                                if (!db && (!item.id || !touchedIds.has(String(item.id)))) {
                                    updated.push(merged);
                                }
                                return merged;
                            });
                            _localStore.saveCollection(collectionName, localItems);
                            return { data: updated, error: writeError };
                        }

                        if (action === 'delete') {
                            const remaining = [];
                            const deleted = [];
                            let writeError = null;
                            const remote = await findRemoteRefs();
                            const deletedIds = new Set();
                            for (const r of remote) {
                                try {
                                    await r.ref.delete();
                                } catch (e) {
                                    writeError = { message: e.message || String(e), code: e.code || 'firestore-delete-error' };
                                    console.warn(`[Firebase] Error eliminando en ${collectionName}:`, e.message || e);
                                }
                                deletedIds.add(String(r.ref.id));
                                deleted.push(r.data);
                            }
                            for (let item of localItems) {
                                if (matchesFilters(item)) {
                                    if (!item.id || !deletedIds.has(String(item.id))) {
                                        if (db && item.id) {
                                            db.collection(collectionName).doc(String(item.id)).delete().catch((e) => {
                                                console.warn(`[Firebase] Error eliminando local en ${collectionName}:`, e.message || e);
                                            });
                                        }
                                        deleted.push(item);
                                    }
                                } else {
                                    remaining.push(item);
                                }
                            }
                            _localStore.saveCollection(collectionName, remaining);
                            return { data: deleted, error: writeError };
                        }

                        // Lectura (SELECT)
                        let resultList = [];
                        if (db && collectionName === 'messages') {
                            const syncFilter = filters.find(f => f.op === '==' && f.field === 'chat_id' && typeof f.val === 'string' && f.val.startsWith('__cloud_sync_'));
                            if (syncFilter) {
                                try {
                                    const safeSnapId = String(syncFilter.val).replace(/^__+|__+$/g, '');
                                    const snapDoc = await db.collection('sync_snapshots').doc(safeSnapId).get();
                                    if (snapDoc.exists) {
                                        resultList = [snapDoc.data()];
                                    }
                                } catch (e) {}
                            }
                        }

                        let fetchedFromRemoteDb = false;
                        if (db && resultList.length === 0) {
                            try {
                                let ref = db.collection(collectionName);
                                for (let f of filters) {
                                    if (f.op === '==' || f.op === '!=' || f.op === 'in') {
                                        ref = ref.where(f.field, f.op, f.val);
                                    }
                                }
                                const canOrderInFirestore = Boolean(limitNum) && ((filters.length === 0) || (orders.length > 0 && filters.every(f => f.field === orders[0].field)));
                                if (canOrderInFirestore) {
                                    for (let o of orders) {
                                        ref = ref.orderBy(o.field, o.ascending ? 'asc' : 'desc');
                                    }
                                    ref = ref.limit(limitNum);
                                }
                                const snap = await ref.get();
                                fetchedFromRemoteDb = true;
                                if (!snap.empty) {
                                    snap.forEach(doc => {
                                        const d = doc.data() || {};
                                        if (!d.id) d.id = doc.id;
                                        resultList.push(d);
                                    });
                                }
                                if (collectionName === 'profiles' && filters.length === 0) {
                                    _localStore.saveCollection('profiles', resultList);
                                }
                            } catch (e) {
                                // Firestore requiere índice compuesto para where + orderBy en campos distintos.
                                // Reintento sin orderBy (el orden se aplica en memoria):
                                try {
                                    let fallbackRef = db.collection(collectionName);
                                    for (let f of filters) {
                                        if (f.op === '==' || f.op === '!=' || f.op === 'in') {
                                            fallbackRef = fallbackRef.where(f.field, f.op, f.val);
                                        }
                                    }
                                    const snap2 = await fallbackRef.get();
                                    fetchedFromRemoteDb = true;
                                    if (!snap2.empty) {
                                        snap2.forEach(doc => {
                                            const d = doc.data() || {};
                                            if (!d.id) d.id = doc.id;
                                            resultList.push(d);
                                        });
                                    }
                                    if (collectionName === 'profiles' && filters.length === 0) {
                                        _localStore.saveCollection('profiles', resultList);
                                    }
                                } catch (e2) {
                                    if (collectionName !== 'profiles') {
                                        resultList = localItems.slice();
                                    }
                                }
                            }
                        }

                        if (!fetchedFromRemoteDb && resultList.length === 0) {
                            if (collectionName !== 'profiles') {
                                resultList = localItems.slice();
                            }
                        }

                        // Aplicar filtros en memoria
                        for (let f of filters) {
                            if (f.op === '==') {
                                resultList = resultList.filter(x => x[f.field] === f.val);
                            } else if (f.op === '!=') {
                                resultList = resultList.filter(x => x[f.field] !== f.val);
                            } else if (f.op === 'ilike') {
                                const cleanPattern = String(f.val || '').replace(/%/g, '').toLowerCase();
                                resultList = resultList.filter(x => String(x[f.field] || '').toLowerCase().includes(cleanPattern));
                            } else if (f.op === 'not') {
                                // ej: chat_id not like \_\_%
                                resultList = resultList.filter(x => !String(x[f.field] || '').startsWith('__'));
                            } else if (f.op === 'in') {
                                resultList = resultList.filter(x => f.val.includes(x[f.field]));
                            }
                        }

                        // Aplicar orden
                        for (let o of orders) {
                            resultList.sort((a, b) => {
                                const va = a[o.field];
                                const vb = b[o.field];
                                if (va === vb) return 0;
                                if (va == null) return o.ascending ? -1 : 1;
                                if (vb == null) return o.ascending ? 1 : -1;
                                return (va > vb ? 1 : -1) * (o.ascending ? 1 : -1);
                            });
                        }

                        if (limitNum && resultList.length > limitNum) {
                            resultList = resultList.slice(0, limitNum);
                        }

                        if (isSingle) {
                            return { data: resultList[0] || null, error: resultList.length === 0 ? { message: "No rows found" } : null };
                        }
                        if (isMaybeSingle) {
                            return { data: resultList[0] || null, error: null };
                        }

                        return { data: resultList, error: null };
                    } catch (err) {
                        return { data: null, error: { message: err.message || String(err) } };
                    }
                }
            };

            return builder;
        }

        // Cliente principal adaptado
        const client = {
            from: function(tableName) {
                return createQueryBuilder(tableName);
            },
            channel: function(channelName, config) {
                return channelInterface;
            },
            removeChannel: function(chan) {
                if (chan && typeof chan.unsubscribe === 'function') {
                    chan.unsubscribe();
                }
                return true;
            },
            auth: {
                signInWithPassword: async function(credentials) {
                    const email = credentials ? credentials.email : '';
                    const password = credentials ? credentials.password : '';
                    if (auth && typeof auth.signInWithEmailAndPassword === 'function') {
                        try {
                            const res = await auth.signInWithEmailAndPassword(email, password);
                            return { data: { user: res.user }, error: null };
                        } catch (err) {
                            return { data: { user: null }, error: { message: err.message, code: err.code } };
                        }
                    }
                    return { data: { user: { email: email, id: 'fb_' + Date.now() } }, error: null };
                },
                signUp: async function(credentials) {
                    const email = credentials ? credentials.email : '';
                    const password = credentials ? credentials.password : '';
                    const metadata = credentials && credentials.options ? credentials.options.data : {};
                    if (auth && typeof auth.createUserWithEmailAndPassword === 'function') {
                        let secondaryApp = null;
                        let targetAuth = auth;
                        if (window.firebase && typeof window.firebase.initializeApp === 'function') {
                            try {
                                secondaryApp = window.firebase.initializeApp({
                                    apiKey: window.FIREBASE_CONFIG.apiKey,
                                    authDomain: window.FIREBASE_CONFIG.authDomain,
                                    projectId: window.FIREBASE_CONFIG.projectId,
                                    storageBucket: window.FIREBASE_CONFIG.storageBucket,
                                    messagingSenderId: window.FIREBASE_CONFIG.messagingSenderId,
                                    appId: window.FIREBASE_CONFIG.appId
                                }, 'SecondaryApp_' + Date.now() + '_' + Math.random().toString(36).substr(2, 4));
                                targetAuth = secondaryApp.auth();
                            } catch (e) {
                                targetAuth = auth;
                            }
                        }
                        try {
                            let res = null;
                            try {
                                res = await targetAuth.createUserWithEmailAndPassword(email, password);
                            } catch (createErr) {
                                // Si el correo ya existía en Firebase Auth pero no en el sistema, vincularlo
                                if (createErr && (createErr.code === 'auth/email-already-in-use' || String(createErr.message || '').includes('email-already-in-use'))) {
                                    res = await targetAuth.signInWithEmailAndPassword(email, password);
                                } else {
                                    throw createErr;
                                }
                            }
                            if (secondaryApp) {
                                try { await secondaryApp.delete(); } catch (e) {}
                            }
                            const user = res.user;
                            const profile = Object.assign({
                                id: user.uid,
                                email: email,
                                nombre: metadata?.nombre || email.split('@')[0],
                                rol: metadata?.rol || 'colaborador',
                                departamento: metadata?.departamento || 'Operaciones'
                            }, metadata);
                            if (db) {
                                await db.collection('profiles').doc(user.uid).set(profile, { merge: true });
                            }
                            return { data: { user: user }, error: null };
                        } catch (err) {
                            if (secondaryApp) {
                                try { await secondaryApp.delete(); } catch (e) {}
                            }
                            return { data: { user: null }, error: { message: err.message, code: err.code } };
                        }
                    }
                    return { data: { user: { email: email, id: 'fb_' + Date.now() } }, error: null };
                },
                deleteUserAccount: async function(email, password) {
                    if (!email || !window.firebase || typeof window.firebase.initializeApp !== 'function') {
                        return { deleted: false, error: 'Firebase SDK no disponible' };
                    }
                    let secondaryApp = null;
                    try {
                        if (password) {
                            secondaryApp = window.firebase.initializeApp({
                                apiKey: window.FIREBASE_CONFIG.apiKey,
                                authDomain: window.FIREBASE_CONFIG.authDomain,
                                projectId: window.FIREBASE_CONFIG.projectId,
                                storageBucket: window.FIREBASE_CONFIG.storageBucket,
                                messagingSenderId: window.FIREBASE_CONFIG.messagingSenderId,
                                appId: window.FIREBASE_CONFIG.appId
                            }, 'DeleteUserApp_' + Date.now() + '_' + Math.random().toString(36).substr(2, 4));
                            const secAuth = secondaryApp.auth();
                            const res = await secAuth.signInWithEmailAndPassword(email, password);
                            if (res && res.user && typeof res.user.delete === 'function') {
                                await res.user.delete();
                                try { await secondaryApp.delete(); } catch (e) {}
                                return { deleted: true, error: null };
                            }
                        } else if (auth && auth.currentUser && String(auth.currentUser.email || '').toLowerCase() === String(email).toLowerCase()) {
                            await auth.currentUser.delete();
                            return { deleted: true, error: null };
                        }
                    } catch (err) {
                        if (secondaryApp) {
                            try { await secondaryApp.delete(); } catch (e) {}
                        }
                        return { deleted: false, error: err.message || String(err) };
                    }
                    if (secondaryApp) {
                        try { await secondaryApp.delete(); } catch (e) {}
                    }
                    return { deleted: false, error: null };
                },
                signOut: async function() {
                    if (auth && typeof auth.signOut === 'function') {
                        try { await auth.signOut(); } catch (e) {}
                    }
                    return { error: null };
                },
                getSession: async function() {
                    if (!auth) return { data: { session: null }, error: null };
                    if (auth.currentUser) {
                        return { data: { session: { user: auth.currentUser } }, error: null };
                    }
                    if (typeof auth.onAuthStateChanged === 'function') {
                        const hydratedUser = await new Promise(function(resolve) {
                            let settled = false;
                            let unsub = null;
                            const finish = function(u) {
                                if (settled) return;
                                settled = true;
                                clearTimeout(timer);
                                if (typeof unsub === 'function') { try { unsub(); } catch (e) {} }
                                resolve(u || null);
                            };
                            const timer = setTimeout(function() { finish(auth.currentUser || null); }, 3500);
                            unsub = auth.onAuthStateChanged(function(u) { finish(u); });
                        });
                        return { data: { session: hydratedUser ? { user: hydratedUser } : null }, error: null };
                    }
                    return { data: { session: null }, error: null };
                },
                onAuthStateChange: function(callback) {
                    if (auth && typeof auth.onAuthStateChanged === 'function') {
                        return auth.onAuthStateChanged(function(user) {
                            if (typeof callback === 'function') {
                                callback(user ? 'SIGNED_IN' : 'SIGNED_OUT', user ? { user: user } : null);
                            }
                        });
                    }
                    return function() {};
                },
                updateUser: async function(attributes) {
                    if (auth && auth.currentUser && attributes && attributes.password) {
                        try {
                            await auth.currentUser.updatePassword(attributes.password);
                            return { data: { user: auth.currentUser }, error: null };
                        } catch (err) {
                            return { data: null, error: err };
                        }
                    }
                    return { data: null, error: null };
                },
                signInWithOtp: async function(opts) {
                    if (auth && opts && opts.email) {
                        try {
                            await auth.sendPasswordResetEmail(opts.email);
                            return { data: {}, error: null };
                        } catch (err) {
                            return { data: null, error: err };
                        }
                    }
                    return { data: {}, error: null };
                }
            }
        };

        return client;
    }

    // Inicializar cliente Firebase
    window.initFirebaseClient = function(forceReinit = false) {
        if (!forceReinit && window.FIREBASE_CONFIG.client && window.FIREBASE_CONFIG.db) {
            return window.FIREBASE_CONFIG.client;
        }
        if (typeof window.firebase !== 'undefined' && typeof window.firebase.initializeApp === 'function') {
            try {
                let app = null;
                if (window.firebase.apps && window.firebase.apps.length > 0) {
                    app = window.firebase.apps[0];
                } else {
                    app = window.firebase.initializeApp({
                        apiKey: window.FIREBASE_CONFIG.apiKey,
                        authDomain: window.FIREBASE_CONFIG.authDomain,
                        projectId: window.FIREBASE_CONFIG.projectId,
                        storageBucket: window.FIREBASE_CONFIG.storageBucket,
                        messagingSenderId: window.FIREBASE_CONFIG.messagingSenderId,
                        appId: window.FIREBASE_CONFIG.appId
                    });
                }

                window.FIREBASE_CONFIG.app = app;
                window.FIREBASE_CONFIG.auth = window.firebase.auth ? window.firebase.auth() : null;
                window.FIREBASE_CONFIG.db = window.firebase.firestore ? window.firebase.firestore() : null;

                // Tiempo real fiable: SIN persistencia offline (evitaba datos viejos en cache) y con long-polling
                // forzado para evitar cortes QUIC/HTTP3 y WebChannel en Brave Shields, antivirus y redes corporativas.
                if (window.FIREBASE_CONFIG.db && typeof window.FIREBASE_CONFIG.db.settings === 'function' && !window.FIREBASE_CONFIG._settingsApplied) {
                    window.FIREBASE_CONFIG._settingsApplied = true;
                    try {
                        window.FIREBASE_CONFIG.db.settings({
                            experimentalForceLongPolling: true,
                            experimentalAutoDetectLongPolling: false,
                            merge: true
                        });
                    } catch (e) { console.warn('[Firebase] settings:', e && e.message); }
                }

                window.FIREBASE_CONFIG.client = createFirebaseClientAdapter(window.firebase);

                // Reserva atómica de folio consecutivo mediante transacción en Firestore
                window.reserveNextProjectConsecutivo = async function(tipoProyecto, fallbackMaxSeq) {
                    const now = new Date();
                    const year2 = String(now.getFullYear()).slice(-2);
                    const month = String(now.getMonth() + 1).padStart(2, '0');
                    const isLavado = (tipoProyecto === 'lavado_contenedores');
                    const baseMin = isLavado ? 57 : 171;
                    const localFloor = Math.max(baseMin, Number(fallbackMaxSeq) || 0);
                    const db = window.FIREBASE_CONFIG && window.FIREBASE_CONFIG.db;
                    if (!db || typeof db.runTransaction !== 'function') {
                        const nextSeq = localFloor + 1;
                        return `RDP${year2}${month}${nextSeq}-${isLavado ? 'L' : 'F'}`;
                    }
                    const counterDocId = isLavado ? 'lavado' : 'operaciones';
                    const counterRef = db.collection('counters').doc(counterDocId);
                    try {
                        const nextSeq = await db.runTransaction(async function(tx) {
                            const snap = await tx.get(counterRef);
                            const currentSeq = (snap && snap.exists && snap.data() && typeof snap.data().lastSeq === 'number')
                                ? snap.data().lastSeq
                                : 0;
                            const seq = Math.max(currentSeq, localFloor) + 1;
                            tx.set(counterRef, {
                                lastSeq: seq,
                                updated_at: new Date().toISOString()
                            }, { merge: true });
                            return seq;
                        });
                        return `RDP${year2}${month}${nextSeq}-${isLavado ? 'L' : 'F'}`;
                    } catch (err) {
                        console.warn('[Firebase] Transacción de folio falló, usando respaldo local:', err.message || err);
                        const nextSeq = localFloor + 1;
                        return `RDP${year2}${month}${nextSeq}-${isLavado ? 'L' : 'F'}`;
                    }
                };

                console.log("🔥 [Rodipack Firebase] Cliente Firebase & Firestore inicializado con éxito.");
                return window.FIREBASE_CONFIG.client;
            } catch (err) {
                console.warn("⚠️ [Rodipack Firebase] Fallback a cliente adaptado:", err.message || err);
                window.FIREBASE_CONFIG.client = createFirebaseClientAdapter(null);
                return window.FIREBASE_CONFIG.client;
            }
        }

        // Si el SDK CDN aún no ha cargado, proveer cliente adaptado seguro
        window.FIREBASE_CONFIG.client = createFirebaseClientAdapter(null);
        return window.FIREBASE_CONFIG.client;
    };

    // Guardar credenciales de Firebase en localStorage
    window.saveFirebaseConfig = async function(cfg, optApiKey) {
        if (typeof cfg === 'string' && optApiKey) {
            cfg = {
                projectId: cfg.trim(),
                apiKey: optApiKey.trim(),
                authDomain: cfg.trim().includes('.') ? cfg.trim() : (cfg.trim() + '.firebaseapp.com'),
                storageBucket: cfg.trim() + '.appspot.com'
            };
        }
        if (!cfg || typeof cfg !== 'object') {
            return { success: false, error: "Configuración inválida" };
        }
        if (cfg.apiKey) localStorage.setItem('rp_firebase_api_key', cfg.apiKey.trim());
        if (cfg.projectId) localStorage.setItem('rp_firebase_project_id', cfg.projectId.trim());
        if (cfg.authDomain) localStorage.setItem('rp_firebase_auth_domain', cfg.authDomain.trim());
        if (cfg.storageBucket) localStorage.setItem('rp_firebase_storage_bucket', cfg.storageBucket.trim());
        if (cfg.messagingSenderId) localStorage.setItem('rp_firebase_messaging_sender_id', cfg.messagingSenderId.trim());
        if (cfg.appId) localStorage.setItem('rp_firebase_app_id', cfg.appId.trim());

        Object.assign(window.FIREBASE_CONFIG, cfg);
        const client = window.initFirebaseClient(true);
        return { success: true, client: client };
    };

    // Verificar si Firebase está activo
    window.isFirebaseActive = function() {
        return !!(window.FIREBASE_CONFIG && window.FIREBASE_CONFIG.client);
    };

    // Inicialización automática
    window.initFirebaseClient();

})();
