/**
 * ============================================================================
 * Pelitos Veterinaria & Estética — Conector Firebase Auth + Cloud Firestore
 * ============================================================================
 * Arquitectura Segura y Resiliente:
 *   1. Inicialización única con `auth.authStateReady()` para no pisar sesiones
 *      reales de clientes (Email/Password) con sesiones anónimas.
 *   2. Anonymous Auth perezoso (solo cuando un visitante sin cuenta envía una
 *      cita, consulta IA o lee reseñas públicas).
 *   3. Gestión real de perfiles de tutores en `usuarios/{uid}` sujeta a
 *      `emailVerified === true` y a las reglas de `firestore.rules`.
 *   4. Cola fuera de línea para citas (`pelitos_citas_pendientes`) con UUID.
 * ============================================================================
 */

(function (window) {
  'use strict';

  var db = null;
  var auth = null;
  var authModule = null;
  var initPromise = null;
  var sincronizando = false;

  var STORAGE_KEYS = {
    citas: 'pelitos_citas',
    citasPendientes: 'pelitos_citas_pendientes',
    resenas: 'pelitos_resenas'
  };

  function esPlaceholder(valor) {
    if (typeof valor !== 'string') return true;
    var limpio = valor.trim();
    if (!limpio) return true;
    return /^(TU_|YOUR_|REPLACE_|PENDIENTE|EXAMPLE)/i.test(limpio);
  }

  function generarUUID() {
    try {
      if (typeof window.crypto !== 'undefined' && typeof window.crypto.randomUUID === 'function') {
        return window.crypto.randomUUID();
      }
    } catch (_) {}
    var timestamp = Date.now().toString(36);
    var rand = Math.random().toString(36).substring(2, 10);
    return 'plt-' + timestamp + '-' + rand;
  }

  function formatearTelefono(raw) {
    var limpio = String(raw || '')
      .trim()
      .replace(/[^\d+ -]/g, '');

    if (limpio.length >= 7 && !limpio.startsWith('+')) {
      limpio = '+51 ' + limpio.slice(0, 15);
    } else {
      limpio = limpio.slice(0, 20);
    }
    return limpio.trim().slice(0, 20);
  }

  function esperarAuthListo(authInstance, firebaseAuth) {
    if (!authInstance) return Promise.resolve();
    if (typeof authInstance.authStateReady === 'function') {
      return authInstance.authStateReady();
    }
    return new Promise(function (resolve) {
      var unsub = firebaseAuth.onAuthStateChanged(
        authInstance,
        function () {
          if (typeof unsub === 'function') unsub();
          resolve();
        },
        function () {
          if (typeof unsub === 'function') unsub();
          resolve();
        }
      );
    });
  }

  var PelitosDB = {
    estaListo: false,
    modoLocal: true,
    initError: null,
    db: null,
    auth: null,
    authModule: null,
    firestore: null,

    /**
     * Indica si existen credenciales reales de Firebase en js/firebase-config.js
     */
    isConfigured: function () {
      var cfg = window.PELITOS_FIREBASE_CONFIG;
      return Boolean(
        cfg &&
        !esPlaceholder(cfg.apiKey) &&
        !esPlaceholder(cfg.authDomain) &&
        !esPlaceholder(cfg.projectId)
      );
    },

    /**
     * Devuelve la promesa de inicialización (idempotente)
     */
    whenReady: function () {
      return this.init();
    },

    /**
     * Inicializa Firebase App, Auth y Cloud Firestore una sola vez
     */
    init: function () {
      if (initPromise) return initPromise;

      var self = this;
      initPromise = (async function () {
        if (!self.isConfigured()) {
          self.modoLocal = true;
          self.estaListo = true;
          self.initError = 'FIREBASE_NOT_CONFIGURED';
          return self;
        }

        try {
          var cfg = window.PELITOS_FIREBASE_CONFIG;
          var firebaseApp = await import('https://www.gstatic.com/firebasejs/10.12.0/firebase-app.js');
          var firestore = await import('https://www.gstatic.com/firebasejs/10.12.0/firebase-firestore.js');
          var firebaseAuth = await import('https://www.gstatic.com/firebasejs/10.12.0/firebase-auth.js');

          var existingApps = typeof firebaseApp.getApps === 'function' ? firebaseApp.getApps() : [];
          var app = existingApps.length ? existingApps[0] : firebaseApp.initializeApp(cfg);

          db = firestore.getFirestore(app);
          auth = firebaseAuth.getAuth(app);
          auth.languageCode = 'es';
          authModule = firebaseAuth;

          self.db = db;
          self.auth = auth;
          self.authModule = authModule;
          self.firestore = firestore;
          self.modoLocal = false;
          self.initError = null;

          // Esperar a que Firebase restaure cualquier sesión persistida antes de operar
          await esperarAuthListo(auth, firebaseAuth);
          self.estaListo = true;

          console.info('[Pelitos DB] Conectado a Firebase (' + cfg.projectId + ').');

          // Solo sincronizar si realmente hay citas pendientes en cola offline
          try {
            var pendientesRaw = localStorage.getItem(STORAGE_KEYS.citasPendientes);
            var pendientes = pendientesRaw ? JSON.parse(pendientesRaw) : [];
            if (Array.isArray(pendientes) && pendientes.length > 0) {
              self.sincronizarColaPendiente();
            }
          } catch (_) {}
        } catch (err) {
          console.warn('[Pelitos DB] Error al inicializar Firebase:', err && err.message ? err.message : err);
          self.modoLocal = true;
          self.estaListo = true;
          self.initError = (err && err.code) || (err && err.message) || 'FIREBASE_INIT_ERROR';
        }
        return self;
      })();

      return initPromise;
    },

    /**
     * Garantiza una sesión activa en Firebase Auth para escrituras públicas
     * controladas (citas, triaje IA). Jamás reemplaza a un usuario real logueado.
     */
    asegurarSesion: async function () {
      await this.whenReady();
      if (this.modoLocal || !auth || !authModule) return null;

      await esperarAuthListo(auth, authModule);
      if (auth.currentUser && auth.currentUser.uid) {
        return auth.currentUser.uid;
      }

      try {
        var cred = await authModule.signInAnonymously(auth);
        return cred && cred.user ? cred.user.uid : null;
      } catch (errAuth) {
        console.warn(
          '[Pelitos DB] No se pudo crear sesión anónima en Firebase Auth (habilita Anonymous Auth si deseas guardar citas sin inicio de sesión):',
          errAuth && errAuth.message ? errAuth.message : errAuth
        );
        return null;
      }
    },

    /**
     * Lee el perfil privado de un tutor autenticado y verificado desde `usuarios/{uid}`
     */
    obtenerPerfilUsuario: async function (uid) {
      await this.whenReady();
      if (this.modoLocal || !db || !this.firestore || !uid) return null;
      try {
        var ref = this.firestore.doc(db, 'usuarios', uid);
        var snap = await this.firestore.getDoc(ref);
        return snap.exists() ? snap.data() : null;
      } catch (err) {
        console.warn('[Pelitos DB] No se pudo leer el perfil del usuario:', err && err.message ? err.message : err);
        return null;
      }
    },

    /**
     * Crea el documento inicial de perfil en `usuarios/{uid}` tras el registro real
     */
    crearPerfilUsuario: async function (uid, datos) {
      await this.whenReady();
      if (this.modoLocal || !db || !this.firestore || !uid || !datos) return false;

      var payload = {
        nombre: String(datos.nombre || '').trim().slice(0, 80),
        email: String(datos.email || '').trim().toLowerCase().slice(0, 120),
        rol: 'cliente',
        verificado: Boolean(auth && auth.currentUser && auth.currentUser.emailVerified),
        createdAt: this.firestore.serverTimestamp()
      };

      var tel = formatearTelefono(datos.telefono);
      if (tel.length >= 7) payload.telefono = tel;

      var mascota = String(datos.mascota || '').trim().slice(0, 60);
      if (mascota) payload.mascota = mascota;

      var raza = String(datos.raza || '').trim().slice(0, 60);
      if (raza) payload.raza = raza;

      var edad = String(datos.edad || '').trim().slice(0, 30);
      if (edad) payload.edad = edad;

      var ref = this.firestore.doc(db, 'usuarios', uid);
      await this.firestore.setDoc(ref, payload);
      return true;
    },

    /**
     * Actualiza campos editables del perfil en `usuarios/{uid}` (solo si el correo está verificado)
     */
    actualizarPerfilUsuario: async function (uid, datos) {
      await this.whenReady();
      if (this.modoLocal || !db || !this.firestore || !auth || !auth.currentUser) {
        throw new Error('FIREBASE_NOT_READY');
      }
      if (auth.currentUser.isAnonymous || auth.currentUser.uid !== uid || !auth.currentUser.emailVerified) {
        throw new Error('EMAIL_NOT_VERIFIED');
      }

      var ref = this.firestore.doc(db, 'usuarios', uid);
      var snap = await this.firestore.getDoc(ref);

      if (!snap.exists()) {
        return this.crearPerfilUsuario(uid, {
          nombre: datos.nombre || auth.currentUser.displayName || 'Cliente Pelitos',
          email: auth.currentUser.email || '',
          telefono: datos.telefono || '',
          mascota: datos.mascota || '',
          raza: datos.raza || '',
          edad: datos.edad || ''
        });
      }

      var updatePayload = {
        verificado: true,
        updatedAt: this.firestore.serverTimestamp()
      };

      if (typeof datos.nombre === 'string' && datos.nombre.trim().length >= 2) {
        updatePayload.nombre = datos.nombre.trim().slice(0, 80);
      }
      if (typeof datos.telefono === 'string') {
        var tel = formatearTelefono(datos.telefono);
        if (tel.length >= 7) {
          updatePayload.telefono = tel;
        } else if (datos.telefono.trim() === '') {
          updatePayload.telefono = this.firestore.deleteField();
        }
      }
      if (typeof datos.mascota === 'string') {
        var masc = datos.mascota.trim().slice(0, 60);
        updatePayload.mascota = masc ? masc : this.firestore.deleteField();
      }
      if (typeof datos.raza === 'string') {
        var rz = datos.raza.trim().slice(0, 60);
        updatePayload.raza = rz ? rz : this.firestore.deleteField();
      }
      if (typeof datos.edad === 'string') {
        var ed = datos.edad.trim().slice(0, 30);
        updatePayload.edad = ed ? ed : this.firestore.deleteField();
      }

      await this.firestore.updateDoc(ref, updatePayload);
      return true;
    },

    /**
     * Sincroniza `verificado: true` en Firestore cuando Firebase Auth confirma el correo
     */
    sincronizarEstadoVerificado: async function (uid) {
      await this.whenReady();
      if (this.modoLocal || !db || !this.firestore || !auth || !auth.currentUser) return false;
      if (auth.currentUser.isAnonymous || auth.currentUser.uid !== uid || !auth.currentUser.emailVerified) {
        return false;
      }
      try {
        var ref = this.firestore.doc(db, 'usuarios', uid);
        var snap = await this.firestore.getDoc(ref);
        if (!snap.exists()) {
          await this.crearPerfilUsuario(uid, {
            nombre: auth.currentUser.displayName || (auth.currentUser.email || '').split('@')[0],
            email: auth.currentUser.email || ''
          });
          return true;
        }
        var data = snap.data();
        if (!data || data.verificado !== true) {
          await this.firestore.updateDoc(ref, {
            verificado: true,
            updatedAt: this.firestore.serverTimestamp()
          });
        }
        return true;
      } catch (err) {
        console.warn('[Pelitos DB] No se pudo sincronizar estado verificado:', err && err.message ? err.message : err);
        return false;
      }
    },

    /**
     * Encola una cita médica o estética para sincronización posterior cuando haya red
     */
    encolarCitaPendiente: function (citaDoc) {
      try {
        var raw = localStorage.getItem(STORAGE_KEYS.citasPendientes);
        var pendientes = raw ? JSON.parse(raw) : [];
        if (!Array.isArray(pendientes)) pendientes = [];

        var existe = pendientes.some(function (p) {
          return p.uuid === citaDoc.uuid;
        });

        if (!existe) {
          if (pendientes.length >= 50) {
            pendientes = pendientes.slice(-40);
          }
          pendientes.push(citaDoc);
          localStorage.setItem(STORAGE_KEYS.citasPendientes, JSON.stringify(pendientes));
        }
      } catch (errQuota) {
        console.warn('[Pelitos DB] Error al encolar cita pendiente (cuota local):', errQuota);
      }
    },

    /**
     * Sincroniza las citas acumuladas fuera de línea hacia Google Cloud Firestore
     */
    sincronizarColaPendiente: async function () {
      await this.whenReady();
      if (sincronizando || this.modoLocal || !db || !this.firestore) return;
      if (typeof navigator !== 'undefined' && !navigator.onLine) return;

      var raw = null;
      var pendientes = [];
      try {
        raw = localStorage.getItem(STORAGE_KEYS.citasPendientes);
        pendientes = raw ? JSON.parse(raw) : [];
      } catch (_) {
        return;
      }
      if (!Array.isArray(pendientes) || pendientes.length === 0) return;

      sincronizando = true;
      try {
        var uidActivo = await this.asegurarSesion();
        if (!uidActivo) {
          return;
        }

        var colRef = this.firestore.collection(db, 'citas');
        var restantes = [];

        for (var i = 0; i < pendientes.length; i++) {
          var cita = pendientes[i];
          try {
            var payload = {
              nombre: String(cita.nombre || 'Cliente').trim().slice(0, 80),
              telefono: formatearTelefono(cita.telefono),
              mascota: String(cita.mascota || 'Mascota').trim().slice(0, 60),
              servicio: String(cita.servicio || 'Consulta').trim().slice(0, 80),
              fecha: String(cita.fecha || '').trim().slice(0, 30),
              hora: String(cita.hora || '').trim().slice(0, 25),
              status: 'pendiente',
              userId: uidActivo,
              createdAt: this.firestore.serverTimestamp()
            };
            if (cita.mensaje) payload.mensaje = String(cita.mensaje).trim().slice(0, 600);
            await this.firestore.addDoc(colRef, payload);
          } catch (syncErr) {
            console.warn('[Pelitos DB] Error al sincronizar cita ' + cita.uuid + ':', syncErr);
            restantes.push(cita);
          }
        }

        if (restantes.length > 0) {
          localStorage.setItem(STORAGE_KEYS.citasPendientes, JSON.stringify(restantes));
        } else {
          localStorage.removeItem(STORAGE_KEYS.citasPendientes);
        }
      } catch (err) {
        console.warn('[Pelitos DB] Error durante la sincronización de citas:', err);
      } finally {
        sincronizando = false;
      }
    },

    /**
     * Guarda una nueva cita médica o estética (Esquema estricto compatible con firestore.rules)
     */
    guardarCita: async function (datosCita) {
      if (!datosCita) throw new Error('Datos de cita inválidos');

      var telefonoLimpio = formatearTelefono(datosCita.telefono || datosCita.celular || '');

      var citaDoc = {
        uuid: datosCita.uuid || generarUUID(),
        nombre: String(datosCita.nombre || datosCita.clienteNombre || 'Cliente').trim().slice(0, 80),
        telefono: telefonoLimpio,
        mascota: String(datosCita.mascota || datosCita.mascotaNombre || 'Mascota').trim().slice(0, 60),
        servicio: String(datosCita.servicio || 'Consulta').trim().slice(0, 80),
        fecha: String(datosCita.fecha || new Date().toISOString().split('T')[0]).trim().slice(0, 30),
        hora: String(datosCita.hora || new Date().toLocaleTimeString('es-PE', { hour: '2-digit', minute: '2-digit' })).trim().slice(0, 25),
        status: 'pendiente'
      };

      var mensaje = String(datosCita.mensaje || datosCita.notas || '').trim().slice(0, 600);
      if (mensaje) {
        citaDoc.mensaje = mensaje;
      }

      var guardadoEnNube = false;

      await this.whenReady();
      if (!this.modoLocal && db && this.firestore && (typeof navigator === 'undefined' || navigator.onLine)) {
        try {
          var uidActivo = await this.asegurarSesion();
          if (uidActivo) {
            citaDoc.userId = uidActivo;
            var payloadFirestore = {
              nombre: citaDoc.nombre,
              telefono: citaDoc.telefono,
              mascota: citaDoc.mascota,
              servicio: citaDoc.servicio,
              fecha: citaDoc.fecha,
              hora: citaDoc.hora,
              status: 'pendiente',
              userId: uidActivo,
              createdAt: this.firestore.serverTimestamp()
            };
            if (citaDoc.mensaje) payloadFirestore.mensaje = citaDoc.mensaje;

            var colRef = this.firestore.collection(db, 'citas');
            var docRef = await this.firestore.addDoc(colRef, payloadFirestore);
            citaDoc.id = docRef.id;
            guardadoEnNube = true;
          }
        } catch (err) {
          console.error('[Pelitos DB] Error al guardar cita en Firestore, derivando a cola local:', err);
          guardadoEnNube = false;
        }
      }

      if (!guardadoEnNube) {
        this.encolarCitaPendiente(citaDoc);
      }

      try {
        var rawCitas = localStorage.getItem(STORAGE_KEYS.citas);
        var citasLocales = rawCitas ? JSON.parse(rawCitas) : [];
        if (!Array.isArray(citasLocales)) citasLocales = [];

        if (citasLocales.length >= 60) {
          citasLocales = citasLocales.slice(-50);
        }
        citasLocales.push(Object.assign({}, citaDoc, { id: citaDoc.id || citaDoc.uuid }));
        localStorage.setItem(STORAGE_KEYS.citas, JSON.stringify(citasLocales));
      } catch (errQuota) {
        console.warn('[Pelitos DB] Almacenamiento local restringido o cuota excedida:', errQuota);
      }

      return citaDoc;
    },

    /**
     * Guarda el registro de un triaje conversacional de Pelitos IA
     */
    guardarConsultaIA: async function (triaje) {
      if (!triaje) return;

      var sintomas = Array.isArray(triaje.sintomasDetectados) && triaje.sintomasDetectados.length > 0
        ? triaje.sintomasDetectados.join(', ').slice(0, 1000)
        : String(triaje.sintomas || 'Orientación preventiva').trim().slice(0, 1000);

      var consultaDoc = {
        tipoMascota: String(triaje.tipoMascota || 'Por identificar').trim().slice(0, 60),
        sintomas: sintomas,
        urgencia: String(triaje.urgencia || 'Verde (Informativa)').trim().slice(0, 80),
        servicioSugerido: String(triaje.servicioSugerido || 'Consulta General').trim().slice(0, 100)
      };

      if (triaje.resumen) {
        consultaDoc.resumen = String(triaje.resumen).trim().slice(0, 1500);
      }

      await this.whenReady();
      if (!this.modoLocal && db && this.firestore && (typeof navigator === 'undefined' || navigator.onLine)) {
        try {
          var uidActivo = await this.asegurarSesion();
          if (uidActivo) {
            var payloadFirestore = {
              tipoMascota: consultaDoc.tipoMascota,
              sintomas: consultaDoc.sintomas,
              urgencia: consultaDoc.urgencia,
              servicioSugerido: consultaDoc.servicioSugerido,
              userId: uidActivo,
              createdAt: this.firestore.serverTimestamp()
            };
            if (consultaDoc.resumen) payloadFirestore.resumen = consultaDoc.resumen;

            var colRef = this.firestore.collection(db, 'ia_consultas');
            await this.firestore.addDoc(colRef, payloadFirestore);
          }
        } catch (err) {
          console.warn('[Pelitos DB] Error al registrar triaje IA en Firestore:', err);
        }
      }
    },

    /**
     * Obtiene reseñas públicas aprobadas desde Firestore
     */
    obtenerResenas: async function () {
      await this.whenReady();
      if (!this.modoLocal && db && this.firestore && (typeof navigator === 'undefined' || navigator.onLine)) {
        try {
          var q = this.firestore.query(
            this.firestore.collection(db, 'resenas'),
            this.firestore.where('status', '==', 'aprobada'),
            this.firestore.limit(20)
          );
          var snapshot = await this.firestore.getDocs(q);
          var resenas = [];
          snapshot.forEach(function (doc) {
            var data = doc.data();
            data.id = doc.id;
            resenas.push(data);
          });
          if (resenas.length > 0) return resenas;
        } catch (err) {
          console.warn('[Pelitos DB] Error al consultar reseñas de Firestore:', err);
        }
      }

      try {
        return JSON.parse(localStorage.getItem(STORAGE_KEYS.resenas) || '[]');
      } catch (_) {
        return [];
      }
    }
  };

  window.PelitosDB = PelitosDB;

  if (typeof window.addEventListener === 'function') {
    window.addEventListener('online', function () {
      PelitosDB.sincronizarColaPendiente();
    });
  }

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', function () {
      PelitosDB.init();
    });
  } else {
    PelitosDB.init();
  }
})(window);
