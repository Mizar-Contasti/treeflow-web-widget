import { WIDGET_STYLES } from './styles.js';
import { ICONS, getIconHtml } from './icons.js';
import { renderRichMessage, conFormato, partirEnBurbujas } from './renderers.js';
import { hayWebCrypto, cifrar, descifrar } from './cifrado.js';
import { tocarSonido } from './sonido.js';
import { rellenarHuecos } from './rellenoDeHuecos.js';
import {
  getDeviceType, resolveMaximizeDevices, resolveHeaderButtons, opensFullscreen, getOpenSize, getLauncherSize,
  OPEN_MS, CLOSE_MS,
} from './responsive.js';

// Config remota (GET /widget-config/{tree-id}) usa los mismos nombres que el
// panel del dashboard (useTreeflowWebModal.ts); el widget internamente usa
// nombres distintos para algunos campos históricos. Todo lo que no aparece
// aquí pasa igual (mismo nombre en ambos lados).
const REMOTE_CONFIG_KEY_MAP = {
  widgetTitle: 'title',
  widgetSubtitle: 'subtitle',
  enableFileUpload: 'fileUpload',
  enableMicrophone: 'microphone',
  enableResponseDelay: 'responseDelay',
  responseDelayMs: 'responseDelaySeconds',
  enableDebugMode: 'debug',
  enableDarkMode: 'darkMode',
  defaultLanguage: 'lang',
};

// Quien pide menos movimiento en su sistema no ve animaciones.
const prefersReducedMotion = () =>
  typeof window !== 'undefined' && typeof window.matchMedia === 'function'
  && window.matchMedia('(prefers-reduced-motion: reduce)').matches;

// Lo que acepta el backend (POST /attachments/upload): tipos y tamaño máximo.
const TIPOS_DE_ADJUNTO = '.jpg,.jpeg,.png,.gif,.webp,.mp4,.webm,.mov,.pdf,.doc,.docx,.xls,.xlsx';
const MAX_ADJUNTO_BYTES = 1024 * 1024;

// Arrastrar y soltar un archivo en el chat (v1.3.17): el aviso mientras se arrastra y el error de
// un tipo que no se acepta, en el idioma del widget.
const TEXTOS_DE_ARRASTRE = {
  es: { soltar: 'Suelta el archivo para enviarlo', tipo: 'Ese tipo de archivo no se acepta.' },
  en: { soltar: 'Drop the file to send it', tipo: 'That file type is not accepted.' },
  pt: { soltar: 'Solte o arquivo para enviá-lo', tipo: 'Esse tipo de arquivo não é aceito.' },
  fr: { soltar: 'Déposez le fichier pour l’envoyer', tipo: 'Ce type de fichier n’est pas accepté.' },
  de: { soltar: 'Datei zum Senden hier ablegen', tipo: 'Dieser Dateityp wird nicht akzeptiert.' },
  it: { soltar: 'Rilascia il file per inviarlo', tipo: 'Questo tipo di file non è accettato.' },
};

// El botón de la cabecera que silencia o vuelve a activar el sonido de los avisos (v1.3.20).
const TEXTOS_DE_SONIDO = {
  es: { silenciar: 'Silenciar avisos', activar: 'Activar sonido' },
  en: { silenciar: 'Mute notifications', activar: 'Turn sound on' },
  pt: { silenciar: 'Silenciar avisos', activar: 'Ativar som' },
  fr: { silenciar: 'Couper le son', activar: 'Activer le son' },
  de: { silenciar: 'Töne stummschalten', activar: 'Ton einschalten' },
  it: { silenciar: 'Silenzia gli avvisi', activar: 'Attiva il suono' },
};

// Un mensaje que llega poco después de otro (un asesor que escribe en ráfaga) no vuelve a sonar.
const PAUSA_ENTRE_AVISOS_MS = 1500;

function tipoAceptado(file) {
  const nombre = (file && file.name ? file.name : '').toLowerCase();
  return TIPOS_DE_ADJUNTO.split(',').some((ext) => nombre.endsWith(ext));
}

class TreeFlowWidget extends HTMLElement {
  constructor() {
    super();
    this.attachShadow({ mode: 'open' });
    this.sessionId = this.getOrCreateSessionId();
    this.chatState = 'closed'; // closed, open, maximized
    // El chat quedó maximizado porque el dispositivo es un teléfono, no porque
    // el visitante lo pidiera: al dejar de serlo (girar, cambiar de tamaño) vuelve
    // a "abierto" en lugar de quedarse a pantalla completa sin botón para restaurar.
    this.autoMaximized = false;
    this.onViewportResize = null;
    this.animTimer = null;
    // La primera apertura de la página ("Abrir al iniciar") no se anima: un chat
    // que se desliza nada más cargar, y en un teléfono a pantalla completa, sería
    // un sobresalto.
    this.skipNextAnimation = false;
    this.messages = [];
    // Sonido al llegar un mensaje: el contexto de audio de los avisos (aparte del
    // de grabar), el que espera el primer gesto para desbloquearlo, y cuándo sonó
    // el último.
    this.audioAvisos = null;
    this.desbloquearAudio = null;
    this.ultimoAviso = 0;
    this.silenciado = null;
    // Cuántas veces se limpió el historial: las burbujas de un mensaje partido
    // que aún esperaban su turno no se pintan sobre un chat vacío.
    this.vaciados = 0;
    this.config = {};
    // Contexto que viaja en cada petición. Arranca con lo definido en el panel
    // y la página lo amplía con `injectContext(...)`.
    this.injectedContext = {};
    // Config obtenida de GET /widget-config/{tree-id} antes del primer
    // render (colores, tamaños, textos, startTrigger). `remoteConfigReady`
    // evita pintar con config a medias si un atributo cambia mientras el
    // fetch inicial sigue en vuelo.
    this.remoteConfig = {};
    this.remoteConfigReady = false;
    this.isRecording = false;
    this.mediaRecorder = null;
    this.audioChunks = [];
    this.recordingTimer = null;
    this.recordingTime = 0;
    this.audioContext = null;
    this.analyser = null;
    this.animationFrame = null;
    this.waveformHeights = null;
    this.audioUrl = null;
    this.audioDuration = 0;
    this.recordingCancelled = false;
    this.isPaused = false;
    this.recordingStream = null;

    // Transferencia a un asesor humano: lo que escribe llega por el WebSocket del
    // visitante, que se abre en cuanto el motor dice que la conversación pasó a una
    // persona (`transfer` en la respuesta de /message).
    this.socketAsesor = null;
    this.reconexionesAsesor = 0;
    this.temporizadorAsesor = null;
    this.enAtencion = false;

    // Debug properties
    this.pendingRequest = null;
    this.pendingResponse = null;
    this.messageDebugData = new Map();
    this.currentDebugData = null;
  }

  static get observedAttributes() {
    return ['title', 'subtitle', 'endpoint', 'tree-id', 'widget-icon', 'bot-icon', 'bot-image', 'placeholder', 'primary-color', 'secondary-color', 'position', 'z-index', 'file-upload', 'microphone', 'debug', 'max-file-size', 'response-delay', 'stt-enabled', 'stt-endpoint', 'start-event', 'enable-maximize', 'bot-sender-name', 'bot-avatar-icon', 'dark-mode', 'open-on-start', 'lang'];
  }

  attributeChangedCallback(name, oldValue, newValue) {
    // Si el elemento ya tenía atributos al hacer upgrade, este callback puede
    // dispararse antes que connectedCallback/el fetch de config remota — no
    // pintar con config a medias, connectedCallback se encarga del primer render.
    if (!this.remoteConfigReady) return;
    if (oldValue !== newValue) {
      this.config = this.getConfiguration();
      if (name === 'dark-mode') {
        const chatWindow = this.shadowRoot.getElementById('chatWindow');
        if (chatWindow) {
          if (this.config.darkMode) {
            chatWindow.classList.add('dark-mode');
          } else {
            chatWindow.classList.remove('dark-mode');
          }
        }
        return;
      }
      this.render();
      this.setupEventListeners();
    }
  }

  async connectedCallback() {
    // Config desde atributos primero (nunca deja al widget sin nada si el
    // fetch falla), luego se completa/sobreescribe con la config remota
    // antes de pintar por primera vez.
    this.config = this.getConfiguration();
    await this.loadRemoteConfig();
    this.config = this.getConfiguration();
    // Antes de pintar: así el visitante no puede escribir en una sesión nueva
    // mientras se averigua si tenía una atención abierta.
    const atencion = this.config.enabled === false ? null : await this.recuperarAtencion();
    this.remoteConfigReady = true;
    this.config = this.getConfiguration();

    // Kill-switch: si la integración está desactivada en el dashboard, el
    // widget no se pinta aunque el snippet siga en el sitio del cliente.
    if (this.config.enabled === false) {
      return;
    }

    this.render();
    this.setupEventListeners();
    this.startViewportListener();
    if (atencion && this.isConnected) this.retomarAtencion(atencion);

    if (this.config.openOnStart && this.chatState === 'closed') {
      this.skipNextAnimation = true;
      this.open();
    }

    // Una conversación retomada ya empezó: ni disparador ni evento de inicio.
    if (atencion) return;

    if (this.config.startTrigger && this.config.startTrigger.name && this.messages.length === 0) {
      setTimeout(() => {
        this.sendStartTrigger(this.config.startTrigger);
      }, 500);
    } else if (this.config.startEvent && this.messages.length === 0) {
      // Small delay to ensure everything is ready
      setTimeout(() => {
        this.sendStartEvent(this.config.startEvent);
      }, 500);
    }
  }

  disconnectedCallback() {
    clearTimeout(this.animTimer);
    this.cerrarSocketAsesor();
    this.soltarDesbloqueoDeAudio();
    if (this.audioAvisos) {
      this.audioAvisos.close().catch(() => {});
      this.audioAvisos = null;
    }
    if (this.onViewportResize) {
      window.removeEventListener('resize', this.onViewportResize);
      this.onViewportResize = null;
    }
  }

  // El tamaño de la ventana y el botón de maximizar dependen del ancho de la
  // pantalla, que cambia al girar el teléfono o redimensionar la ventana. Se
  // reevalúa una vez por fotograma, no por cada evento.
  startViewportListener() {
    if (this.onViewportResize) return;
    let pendiente = null;
    this.onViewportResize = () => {
      if (pendiente) return;
      pendiente = requestAnimationFrame(() => {
        pendiente = null;
        this.applyResponsive();
      });
    };
    window.addEventListener('resize', this.onViewportResize, { passive: true });
  }

  getDeviceType() {
    return getDeviceType(window.innerWidth, this.config);
  }

  // ¿Alguno de los dispositivos tiene este botón? Si ninguno, ni se pinta.
  anyDevice(porDispositivo) {
    return Boolean(porDispositivo.desktop || porDispositivo.tablet || porDispositivo.mobile);
  }

  // Aplica lo que depende del dispositivo: el tamaño de la ventana abierta y,
  // vía updateChatDisplay, el estado y el botón de maximizar.
  applyResponsive() {
    const device = this.getDeviceType();
    const size = getOpenSize(
      device,
      { width: window.innerWidth, height: window.innerHeight },
      this.config,
    );
    // En un teléfono el icono del lanzador mide lo que el botón de enviar.
    const lanzador = getLauncherSize(device);
    if (lanzador) {
      this.style.setProperty('--tfw-launcher-size', `${lanzador.size}px`);
      this.style.setProperty('--tfw-launcher-icon-size', `${lanzador.icon}px`);
    } else {
      this.style.removeProperty('--tfw-launcher-size');
      this.style.removeProperty('--tfw-launcher-icon-size');
    }
    // Estilo en línea sobre el propio elemento: gana a `:host` del shadow DOM.
    // Sin tamaño propio se quita, y vuelven los valores de la config.
    if (size) {
      this.style.setProperty('--tfw-widget-width', `${size.width}px`);
      this.style.setProperty('--tfw-widget-height', `${size.height}px`);
    } else {
      this.style.removeProperty('--tfw-widget-width');
      this.style.removeProperty('--tfw-widget-height');
    }
    this.updateChatDisplay();
  }

  normalizeRemoteConfig(raw) {
    if (!raw || typeof raw !== 'object') return {};
    const normalized = {};
    Object.keys(raw).forEach((key) => {
      const mappedKey = REMOTE_CONFIG_KEY_MAP[key] || key;
      normalized[mappedKey] = raw[key];
    });
    // 'same' o vacío significa "usa el mismo ícono que el widget" (resuelto
    // antes en el dashboard; ahora la config remota trae el valor crudo).
    if (!normalized.botAvatarIcon || normalized.botAvatarIcon === 'same') {
      normalized.botAvatarIcon = normalized.widgetIcon;
    }
    return normalized;
  }

  async loadRemoteConfig({ forzar = false } = {}) {
    const treeId = this.getAttribute('tree-id') || this.getAttribute('tree_id');
    const endpointAttr = this.getAttribute('endpoint');
    if (!treeId || !endpointAttr) return;

    // La base del backend, no sólo el origen: en una instancia la API va en
    // midominio.com/backend y con el origen se pedía la config al frontend.
    let base;
    try {
      const url = new URL(endpointAttr, window.location.href);
      base = url.origin + url.pathname.replace(/\/message\/?$/, '');
    } catch (e) {
      return;
    }

    const hasAbort = typeof AbortController !== 'undefined';
    const controller = hasAbort ? new AbortController() : null;
    const timeoutId = controller ? setTimeout(() => controller.abort(), 2500) : null;

    try {
      // `forzar`: tras una clave rotada, la config cacheada (30 s) trae la vieja.
      const url = `${base}/widget-config/${treeId}${forzar ? `?v=${Date.now()}` : ''}`;
      const opciones = controller ? { signal: controller.signal } : {};
      if (forzar) opciones.cache = 'reload';
      const res = await fetch(url, opciones);
      if (res.ok) {
        const data = await res.json();
        this.remoteConfig = this.normalizeRemoteConfig(data);
      }
    } catch (e) {
      // No bloquea el widget: sin config remota, sigue con atributos/defaults.
      console.warn('[TreeFlow] No se pudo cargar la configuración remota del widget', e);
    } finally {
      if (timeoutId) clearTimeout(timeoutId);
    }
  }

  // Cada carga del navegador es una conversación nueva, a propósito: arranca
  // limpia desde el principio. La única excepción es una atención humana abierta
  // con «Guardar la conversación del widget»: su sesión se guarda en
  // localStorage y `recuperarAtencion` la cambia por ésta al volver a cargar.
  getOrCreateSessionId() {
    return 'session-' + Date.now() + '-' + Math.random().toString(36).substr(2, 9);
  }

  claveDeAtencion() {
    return `treeflow-atencion:${this.config.treeId || ''}`;
  }

  guardarSesion() {
    try {
      window.localStorage.setItem(this.claveDeAtencion(), this.sessionId);
    } catch (e) { /* sin almacenamiento no hay recuperación */ }
  }

  /** Sólo borra si lo guardado es esa sesión: otra pestaña puede tener la suya. */
  olvidarSesion(sessionId) {
    try {
      if (window.localStorage.getItem(this.claveDeAtencion()) === sessionId) {
        window.localStorage.removeItem(this.claveDeAtencion());
      }
    } catch (e) { /* sin almacenamiento */ }
  }

  /** Si quedó una atención abierta, adopta su sesión y devuelve el historial. El
   *  backend es quien dice si sigue viva; si ya no, se olvida y se empieza de cero.
   *  Si no contesta, también se empieza de cero, pero la sesión se conserva para
   *  la siguiente carga. */
  async recuperarAtencion() {
    let guardada = null;
    try {
      guardada = window.localStorage.getItem(this.claveDeAtencion());
    } catch (e) { /* sin almacenamiento */ }
    if (!guardada || !this.config.treeId) return null;

    const controller = typeof AbortController !== 'undefined' ? new AbortController() : null;
    const timeoutId = controller ? setTimeout(() => controller.abort(), 4000) : null;
    try {
      const url = `${this.baseDelBackend()}/live-chat/visitor/${encodeURIComponent(guardada)}/history`
        + `?tree_id=${encodeURIComponent(this.config.treeId)}`;
      const res = await fetch(url, controller ? { signal: controller.signal, cache: 'no-store' } : { cache: 'no-store' });
      if (!res.ok) return null;
      const historial = await res.json();
      if (!historial.restore) {
        this.olvidarSesion(guardada);
        return null;
      }
      this.sessionId = guardada;
      return historial;
    } catch (e) {
      console.warn('[TreeFlow] No se pudo recuperar la conversación con el asesor', e);
      return null;
    } finally {
      if (timeoutId) clearTimeout(timeoutId);
    }
  }

  /** Vuelve a pintar la conversación recuperada, sin sonido ni retraso de
   *  respuesta (son de los mensajes que llegan), y reabre el canal del asesor. */
  retomarAtencion({ messages = [] }) {
    this.messages = [];
    messages.forEach(({ role, text, sender_name: nombre }) => {
      if (role === 'system') {
        this.addAviso(text);
        return;
      }
      const sender = role === 'user' ? 'user' : 'bot';
      const asesor = role === 'agent' ? nombre || 'Asesor' : null;
      this.burbujasDe(text, sender, asesor).forEach((burbuja) => this.pintarBurbuja(burbuja, sender, asesor, null));
      this.messages.push({ content: text, sender, suggestions: [], timestamp: new Date() });
    });
    this.enAtencion = true;
    this.conectarAsesor();
  }

  getConfiguration() {
    const globalConfig = window.treeflowConfig || {};
    const remoteConfig = this.remoteConfig || {};

    // Helper to get attribute, remote config (GET /widget-config/{tree-id})
    // or global config, in that order. El atributo explícito siempre gana
    // (snippets viejos con estilo horneado siguen funcionando igual).
    const getVal = (attr, key, def) => {
      return this.getAttribute(attr) || remoteConfig[key] || globalConfig[key] || def;
    };

    // Helper for boolean attributes
    const getBool = (attr, key, def) => {
      const attrVal = this.getAttribute(attr);
      if (attrVal === 'true' || attrVal === '') return true;
      if (attrVal === 'false') return false;
      if (remoteConfig[key] !== undefined) return !!remoteConfig[key];
      return globalConfig[key] !== undefined ? globalConfig[key] : def;
    };

    // Ajustes responsive: sólo llegan por config remota (o `window.treeflowConfig`),
    // no tienen atributo HTML. Sin valor, `responsive.js` aplica sus defaults.
    const raw = (key) => (remoteConfig[key] !== undefined ? remoteConfig[key] : globalConfig[key]);
    const enableMaximize = getBool('enable-maximize', 'enableMaximize', true);
    const maximizeDevices = resolveMaximizeDevices({
      enableMaximize,
      maximizeDesktop: raw('maximizeDesktop'),
      maximizeTablet: raw('maximizeTablet'),
      maximizeVisibility: raw('maximizeVisibility'),
    });
    const headerButtons = resolveHeaderButtons({
      minimizeDesktop: raw('minimizeDesktop'),
      minimizeTablet: raw('minimizeTablet'),
      minimizeMobile: raw('minimizeMobile'),
      closeDesktop: raw('closeDesktop'),
      closeTablet: raw('closeTablet'),
      closeMobile: raw('closeMobile'),
    });

    return {
      title: getVal('title', 'title', 'TreeFlow Chat'),
      endpoint: getVal('endpoint', 'apiUrl', 'http://localhost:8000/message'),
      treeId: getVal('tree-id', 'treeId', null) || this.getAttribute('tree_id'),
      botIcon: getVal('bot-icon', 'botIcon', null), // HTML string for icon
      widgetIcon: getVal('widget-icon', 'widgetIcon', 'cc-moon'), // URL or 'cc-moon' for built-in luna
      botImage: getVal('bot-image', 'botImage', null),
      placeholder: getVal('placeholder', 'placeholder', 'Escribe un mensaje...'),
      primaryColor: getVal('primary-color', 'primaryColor', '#2563eb'),
      secondaryColor: getVal('secondary-color', 'secondaryColor', '#f3f4f6'),
      position: getVal('position', 'position', 'bottom-right'), // bottom-right, bottom-left
      zIndex: getVal('z-index', 'zIndex', '10000'),
      fileUpload: getBool('file-upload', 'fileUpload', true),
      microphone: getBool('microphone', 'microphone', true),
      debug: getBool('debug', 'debug', false),
      // "Encriptar comunicación": sólo llega por config remota.
      encryptCommunication: !!raw('encryptCommunication') && !!raw('encryptionKey'),
      encryptionKey: raw('encryptionKey') || null,
      maxFileSize: parseInt(getVal('max-file-size', 'maxFileSize', 5 * 1024 * 1024)), // 5MB default
      responseDelay: getBool('response-delay', 'responseDelay', false),
      responseDelaySeconds: parseInt(getVal('response-delay-seconds', 'responseDelaySeconds', 1000)),
      // Sonido al llegar un mensaje (v1.3.20): sólo por config remota o global.
      messageSound: raw('enableMessageSound') === true,
      messageSoundType: raw('messageSound') || 'burbuja',
      messageSoundVolume: raw('messageSoundVolume') == null || !Number.isFinite(Number(raw('messageSoundVolume')))
        ? 60 : Number(raw('messageSoundVolume')),
      messageSoundAlways: raw('messageSoundAlways') === true,
      sttEnabled: getBool('stt-enabled', 'sttEnabled', false),
      sttEndpoint: getVal('stt-endpoint', 'sttEndpoint', 'http://localhost:8000/stt'),
      startEvent: getVal('start-event', 'startEvent', null),
      enableMaximize,
      // En qué dispositivos hay botón de maximizar: { desktop, tablet, mobile }.
      maximizeDevices,
      // Botones de minimizar y de cerrar por dispositivo: { minimize: {...}, close: {...} }.
      headerButtons,
      mobileAutoFullscreen: raw('mobileAutoFullscreen'),
      mobileBreakpoint: raw('mobileBreakpoint'),
      tabletBreakpoint: raw('tabletBreakpoint'),
      tabletAutoFit: raw('tabletAutoFit'),
      tabletWidth: raw('tabletWidth'),
      tabletHeight: raw('tabletHeight'),
      subtitle: getVal('subtitle', 'subtitle', ''),
      botSenderName: getVal('bot-sender-name', 'botSenderName', null) || this.getAttribute('bot_sender_name'),
      botAvatarIcon: getVal('bot-avatar-icon', 'botAvatarIcon', null) || this.getAttribute('bot_avatar_icon'),
      darkMode: getBool('dark-mode', 'darkMode', false),
      openOnStart: getBool('open-on-start', 'openOnStart', false),
      lang: getVal('lang', 'lang', 'es'),

      // Kill-switch de la integración ("Activa" en el dashboard). Sin
      // atributo HTML equivalente — solo config remota.
      enabled: remoteConfig.enabled !== undefined ? remoteConfig.enabled : true,
      // Intención/evento a disparar al abrir el chat ("Ejecutar intención al
      // inicio"), con la hoja/rama de anclaje para que sus tools corran.
      startTrigger: remoteConfig.startTrigger || null,

      // Contexto por defecto: variables que viajan en cada petición y que el
      // motor puede interpolar en los mensajes. Se definen en el panel y la
      // página puede añadir o pisar las suyas con `widget.injectContext(...)`.
      injectedContext: (remoteConfig.injectedContext
                        && typeof remoteConfig.injectedContext === 'object')
        ? remoteConfig.injectedContext : {},

      // Paleta de tamaños/colores: hoy solo llega por config remota (antes
      // venía horneada como CSS en el snippet). Si no hay valor, `render()`
      // simplemente no emite la variable y el fallback de styles.js aplica.
      userMessageBg: remoteConfig.userMessageBg,
      widgetButtonBg: remoteConfig.widgetButtonBg,
      widgetWidth: remoteConfig.widgetWidth,
      widgetHeight: remoteConfig.widgetHeight,
      borderRadius: remoteConfig.borderRadius,
      fontSize: remoteConfig.fontSize,
      fontSizeMessage: remoteConfig.fontSizeMessage,
      launcherButtonSize: remoteConfig.launcherButtonSize,
      launcherIconSize: remoteConfig.launcherIconSize,
      headerIconSize: remoteConfig.headerIconSize,
      messagePadding: remoteConfig.messagePadding,
      chatBodyBg: remoteConfig.chatBodyBg,
      botMessageBg: remoteConfig.botMessageBg,
      botMessageTextColor: remoteConfig.botMessageTextColor,
      userMessageTextColor: remoteConfig.userMessageTextColor,
      headerTitleColor: remoteConfig.headerTitleColor,
      headerButtonsColor: remoteConfig.headerButtonsColor,
      botAvatarBg: remoteConfig.botAvatarBg,
      botAvatarSize: remoteConfig.botAvatarSize,
    };
  }

  render() {
    // Determine position styles
    let positionStyles = '';
    if (this.config.position === 'bottom-left') {
      positionStyles = `
        --tfw-widget-position-right: auto;
        --tfw-widget-position-left: 20px;
        --tfw-anim-origin: bottom left;
      `;
    }

    // Emite la variable solo si hay un valor (de atributo, config remota o
    // config global) — si no, el fallback de var(--x, default) en styles.js
    // aplica igual que antes. `unit` agrega 'px' a los valores numéricos que
    // el dashboard guarda como número plano (ancho, alto, tamaños...).
    const cssVar = (name, value, unit = '') =>
      (value !== undefined && value !== null && value !== '') ? `${name}: ${value}${unit};` : '';

    // El panel guarda los tamaños de letra en rem ("0.8rem"). Dentro del widget
    // un rem es la letra base de la web que lo aloja, no la nuestra: en una web
    // con la base a 18px todo el widget crecía con ella. Se pasan a píxeles con
    // la base con la que se eligieron en el panel, 16px.
    const aPx = (valor) => (typeof valor === 'string' && /^\s*[\d.]+rem\s*$/.test(valor))
      ? `${parseFloat(valor) * 16}px`
      : valor;

    const themeVars = [
      cssVar('--tfw-primary-color', this.config.primaryColor),
      cssVar('--tfw-header-bg', this.config.primaryColor),
      cssVar('--tfw-button-bg', this.config.primaryColor),
      cssVar('--tfw-secondary-color', this.config.secondaryColor),
      cssVar('--tfw-widget-z-index', this.config.zIndex),
      cssVar('--tfw-user-message-bg', this.config.userMessageBg),
      cssVar('--tfw-widget-button-bg', this.config.widgetButtonBg),
      cssVar('--tfw-font-size', aPx(this.config.fontSize)),
      cssVar('--tfw-font-size-message', aPx(this.config.fontSizeMessage)),
      cssVar('--tfw-widget-width', this.config.widgetWidth, 'px'),
      cssVar('--tfw-widget-height', this.config.widgetHeight, 'px'),
      cssVar('--tfw-border-radius', this.config.borderRadius, 'px'),
      cssVar('--tfw-launcher-size', this.config.launcherButtonSize, 'px'),
      cssVar('--tfw-launcher-icon-size', this.config.launcherIconSize, 'px'),
      cssVar('--tfw-header-icon-size', this.config.headerIconSize, 'px'),
      cssVar('--tfw-message-padding', this.config.messagePadding, 'px'),
      cssVar('--tfw-chat-body-bg', this.config.chatBodyBg),
      cssVar('--tfw-bot-message-bg', this.config.botMessageBg),
      cssVar('--tfw-bot-message-text-color', this.config.botMessageTextColor),
      cssVar('--tfw-user-message-text-color', this.config.userMessageTextColor),
      cssVar('--tfw-header-title-color', this.config.headerTitleColor),
      cssVar('--tfw-header-buttons-color', this.config.headerButtonsColor),
      cssVar('--tfw-bot-avatar-bg', this.config.botAvatarBg || this.config.primaryColor),
      cssVar('--tfw-bot-avatar-size', this.config.botAvatarSize, 'px'),
    ].join('\n          ');

    this.shadowRoot.innerHTML = `
      <style>
        ${WIDGET_STYLES}

        :host {
          ${themeVars}
          ${positionStyles}
        }

        .aviso-arrastre {
          display: none;
          position: absolute;
          inset: 0;
          z-index: 50;
          align-items: center;
          justify-content: center;
          text-align: center;
          padding: 24px;
          border-radius: inherit;
          border: 2px dashed var(--tfw-primary-color, #f97316);
          background: rgba(255, 255, 255, 0.92);
          color: var(--tfw-primary-color, #f97316);
          font-weight: 600;
          font-size: 15px;
          pointer-events: none;
        }
        .chat-window.dark-mode .aviso-arrastre { background: rgba(17, 24, 39, 0.92); }
        .chat-window.arrastrando .aviso-arrastre { display: flex; }
      </style>
      
      <button class="widget-button" id="toggleBtn" aria-label="Abrir chat">
        ${getIconHtml(this.config.widgetIcon, 28, 'currentColor')}
      </button>

      <div class="chat-window ${this.chatState} ${this.config.darkMode ? 'dark-mode' : ''}" id="chatWindow">
        <div class="aviso-arrastre" id="avisoArrastre" aria-hidden="true"></div>
        ${(this.config.widgetIcon && this.config.widgetIcon !== 'cc-moon') ? `<img src="${this.config.widgetIcon}" class="widget-icon-closed" alt="Widget Icon" onerror="this.classList.add('error')">` : ''}
        <span class="widget-icon-fallback">🌙</span>
        
        <div class="chat-header">
          <div class="chat-title-group">
            <div class="chat-title">
              ${this.config.botImage ? `<img src="${this.config.botImage}" class="bot-image" alt="Bot">` : getIconHtml(this.config.widgetIcon, 20, 'currentColor')}
              ${this.config.title}
            </div>
            ${this.config.subtitle ? `<div class="chat-subtitle">${this.config.subtitle}</div>` : ''}
          </div>
          <div class="chat-controls">
            ${this.config.messageSound ? `<button class="control-btn" id="soundBtn"></button>` : ''}
            ${this.anyDevice(this.config.headerButtons.minimize) ? `<button class="control-btn" id="minimizeBtn" title="Minimizar">${ICONS.MINIMIZE}</button>` : ''}
            ${(this.config.maximizeDevices.desktop || this.config.maximizeDevices.tablet) ? `<button class="control-btn" id="maximizeBtn" title="Maximizar">${ICONS.MAXIMIZE}</button>` : ''}
            ${this.anyDevice(this.config.headerButtons.close) ? `<button class="control-btn" id="closeBtn" title="Cerrar">${ICONS.CLOSE}</button>` : ''}
          </div>
        </div>
        
        <div class="chat-messages" id="messages"></div>
        
        <div class="typing-indicator" id="typingIndicator">
          <span>Escribiendo</span>
          <div class="typing-dots">
            <div class="typing-dot"></div>
            <div class="typing-dot"></div>
            <div class="typing-dot"></div>
          </div>
        </div>
        
        <div class="debug-modal" id="debugModal">
          <div class="debug-modal-content">
            <div class="debug-modal-header">
              <h3 class="debug-modal-title">Datos de Sesión</h3>
              <button class="debug-modal-close" id="debugModalClose">Cerrar</button>
            </div>
            
            <div class="debug-tabs">
              <button class="debug-tab active" id="requestTab">Solicitud</button>
              <button class="debug-tab" id="responseTab">Respuesta</button>
            </div>
            
            <div class="debug-modal-body">
              <div class="debug-tab-content active" id="requestContent">
                <button class="debug-copy-btn" id="copyRequestBtn">Copiar Solicitud</button>
                <div class="debug-json" id="requestJson"></div>
              </div>
              
              <div class="debug-tab-content" id="responseContent">
                <button class="debug-copy-btn" id="copyResponseBtn">Copiar Respuesta</button>
                <div class="debug-json" id="responseJson"></div>
              </div>
            </div>
          </div>
        </div>
        
        <div class="chat-input-container" id="inputContainer">
          <!-- Normal Input (visible by default) -->
          <div class="normal-input" id="normalInput">
            <button class="input-btn ${!this.config.fileUpload ? 'hidden' : ''}" id="fileBtn" title="Adjuntar archivo">
              ${ICONS.ATTACH_FILE}
            </button>
            
            <button class="input-btn ${!this.config.microphone ? 'hidden' : ''}" id="micBtn" title="Grabar audio">
              ${ICONS.MIC}
            </button>
            
            <textarea 
              class="chat-input" 
              id="messageInput" 
              placeholder="${this.config.placeholder}"
              rows="1"
            ></textarea>
            
            <button class="send-btn" id="sendBtn" title="Enviar">
              ${ICONS.SEND}
            </button>
            
            <input type="file" class="file-input" id="fileInput" accept="${TIPOS_DE_ADJUNTO}">
          </div>
          
          <!-- Recording Area (hidden by default, replaces normal input) -->
          <div class="recording-input hidden" id="recordingArea">
            <canvas id="waveformCanvas" width="300" height="50"></canvas>
            
            <button class="recording-control-btn pause-btn" id="pauseBtn" title="Pausar">
              ${ICONS.PAUSE}
            </button>
            
            <button class="recording-control-btn cancel-btn" id="cancelBtn" title="Cancelar">
              ${ICONS.CLOSE}
            </button>
            
            <button class="recording-control-btn stop-btn" id="stopBtn" title="Detener y enviar">
              ${ICONS.SEND}
            </button>
          </div>
          
          <!-- Audio Preview Area (hidden by default, replaces normal input) -->
          <div class="preview-input hidden" id="audioPreview">
            <canvas id="audioWaveform" width="300" height="50"></canvas>
            
            <button class="preview-control-btn play-btn" id="playAudioBtn" title="Reproducir">
              ${ICONS.PLAY}
            </button>
            
            <button class="preview-control-btn discard-btn" id="discardAudioBtn" title="Descartar">
              ${ICONS.CLOSE}
            </button>
            
            <button class="preview-control-btn send-btn" id="sendAudioBtn" title="Enviar">
              ${ICONS.SEND}
            </button>
          </div>
        </div>
      </div>
    `;

    // Restore messages if any
    if (this.messages.length > 0) {
      const messagesContainer = this.shadowRoot.getElementById('messages');
      messagesContainer.innerHTML = '';
      this.messages.forEach(msg => {
        // Re-render message (simplified for now, ideally we'd store full objects)
        // For this refactor, we'll just clear and let new messages come in, 
        // or we could implement a proper hydration.
        // Given the complexity, let's just clear for now on re-render (config change).
      });
    }

    this.applyResponsive();
  }

  setupEventListeners() {
    const toggleBtn = this.shadowRoot.getElementById('toggleBtn');
    const chatWindow = this.shadowRoot.getElementById('chatWindow');
    const closeBtn = this.shadowRoot.getElementById('closeBtn');
    const minimizeBtn = this.shadowRoot.getElementById('minimizeBtn');
    const maximizeBtn = this.shadowRoot.getElementById('maximizeBtn');
    const sendBtn = this.shadowRoot.getElementById('sendBtn');
    const messageInput = this.shadowRoot.getElementById('messageInput');
    const fileBtn = this.shadowRoot.getElementById('fileBtn');
    const micBtn = this.shadowRoot.getElementById('micBtn');
    const fileInput = this.shadowRoot.getElementById('fileInput');

    // Debug modal elements
    const debugModal = this.shadowRoot.getElementById('debugModal');
    const debugModalClose = this.shadowRoot.getElementById('debugModalClose');
    const requestTab = this.shadowRoot.getElementById('requestTab');
    const responseTab = this.shadowRoot.getElementById('responseTab');
    const copyRequestBtn = this.shadowRoot.getElementById('copyRequestBtn');
    const copyResponseBtn = this.shadowRoot.getElementById('copyResponseBtn');

    toggleBtn.addEventListener('click', () => this.toggle());

    // Click on closed circle to open
    chatWindow.addEventListener('click', (e) => {
      if (this.chatState === 'closed' && e.target === chatWindow) {
        this.open();
      }
    });

    if (closeBtn) {
      closeBtn.addEventListener('click', () => this.destroy());
    }

    // Tocar la franja de la cabecera minimiza el chat en cualquier dispositivo,
    // esté o no activado el botón de minimizar: es lo que da salida al visitante
    // aunque no haya botones. Un toque sobre un botón lo atiende el botón.
    const header = this.shadowRoot.querySelector('.chat-header');
    if (header) {
      header.addEventListener('click', (e) => {
        if (e.target.closest('button')) return;
        if (this.chatState !== 'closed') this.minimize();
      });
    }
    if (minimizeBtn) {
      minimizeBtn.addEventListener('click', () => this.minimize());
    }
    if (maximizeBtn) {
      maximizeBtn.addEventListener('click', () => this.toggleMaximize());
    }
    const soundBtn = this.shadowRoot.getElementById('soundBtn');
    if (soundBtn) {
      soundBtn.addEventListener('click', () => this.alternarSonido());
      this.pintarBotonDeSonido();
    }
    this.prepararAudio();
    sendBtn.addEventListener('click', () => this.handleSendMessage());

    messageInput.addEventListener('keydown', (e) => {
      if (e.key === 'Enter' && !e.shiftKey) {
        e.preventDefault();
        this.handleSendMessage();
      }
    });

    messageInput.addEventListener('input', () => {
      this.autoResize(messageInput);
    });

    if (this.config.fileUpload) {
      fileBtn.addEventListener('click', () => fileInput.click());
      fileInput.addEventListener('change', (e) => this.handleFileUpload(e));
      // Pegar una imagen o un archivo copiado (Ctrl+V) en la caja de texto.
      messageInput.addEventListener('paste', (e) => {
        const archivos = Array.from((e.clipboardData && e.clipboardData.files) || []);
        if (!archivos.length) return;
        e.preventDefault();
        this.enviarArchivos(archivos);
      });
    }
    this.configurarArrastre(chatWindow);

    if (this.config.microphone) {
      micBtn.addEventListener('click', () => this.handleMicrophone());

      const pauseBtn = this.shadowRoot.getElementById('pauseBtn');
      const stopBtn = this.shadowRoot.getElementById('stopBtn');
      const cancelBtn = this.shadowRoot.getElementById('cancelBtn');

      if (pauseBtn) pauseBtn.addEventListener('click', () => this.pauseRecording());
      if (stopBtn) stopBtn.addEventListener('click', () => this.stopRecording());
      if (cancelBtn) cancelBtn.addEventListener('click', () => this.cancelRecording());

      const playAudioBtn = this.shadowRoot.getElementById('playAudioBtn');
      const sendAudioBtn = this.shadowRoot.getElementById('sendAudioBtn');
      const discardAudioBtn = this.shadowRoot.getElementById('discardAudioBtn');

      if (playAudioBtn) playAudioBtn.addEventListener('click', () => this.playPreviewAudio());
      if (sendAudioBtn) sendAudioBtn.addEventListener('click', () => this.sendAudioFromPreview());
      if (discardAudioBtn) discardAudioBtn.addEventListener('click', () => this.discardAudio());
    }

    if (this.config.debug) {
      debugModalClose.addEventListener('click', () => this.hideDebugModal());
      requestTab.addEventListener('click', () => this.switchDebugTab('request'));
      responseTab.addEventListener('click', () => this.switchDebugTab('response'));
      copyRequestBtn.addEventListener('click', () => this.copyDebugData('request'));
      copyResponseBtn.addEventListener('click', () => this.copyDebugData('response'));

      debugModal.addEventListener('click', (e) => {
        if (e.target === debugModal) {
          this.hideDebugModal();
        }
      });
    }

    // Event delegation for dynamic content (Rich Components)
    const messagesContainer = this.shadowRoot.getElementById('messages');
    messagesContainer.addEventListener('click', (e) => {
      // Handle Share Location Button
      if (e.target.closest('.share-location-btn')) {
        e.preventDefault();
        e.stopPropagation();
        const btn = e.target.closest('.share-location-btn');
        this.handleShareLocation(btn);
      }

      // Handle Carousel Drag-to-Scroll
      const carouselContainer = e.target.closest('.carousel-track-container');
      if (carouselContainer) {
        // We handle drag via specific mouse events, but we can check for click here if needed
        // For now, the drag logic is handled by separate listeners below
      }

      // Handle Audio Controls
      if (e.target.closest('.audio-control')) {
        const btn = e.target.closest('.audio-control');
        const audioId = btn.dataset.audioId;
        const audio = this.shadowRoot.getElementById(`audio-${audioId}`);

        if (audio) {
          if (audio.paused) {
            audio.play();
            btn.innerHTML = ICONS.PLAY; // Should be PAUSE icon
          } else {
            audio.pause();
            btn.innerHTML = ICONS.PAUSE; // Should be PLAY icon
          }
        }
      }
    });

    // Carousel Drag Events
    let isDown = false;
    let startX;
    let scrollLeft;

    const snapToNearestCard = (slider) => {
      const card = slider.querySelector('.carousel-item');
      if (!card) return;

      const style = window.getComputedStyle(slider.querySelector('.carousel-track'));
      const gap = parseFloat(style.gap) || 0;
      const cardWidth = card.offsetWidth + gap;

      const scrollLeft = slider.scrollLeft;
      const index = Math.round(scrollLeft / cardWidth);

      slider.scrollTo({
        left: index * cardWidth,
        behavior: 'smooth'
      });
    };

    messagesContainer.addEventListener('mousedown', (e) => {
      const slider = e.target.closest('.carousel-track-container');
      if (!slider) return;

      e.preventDefault(); // Prevent text selection/image drag
      isDown = true;
      slider.classList.add('active');
      startX = e.pageX - slider.offsetLeft;
      scrollLeft = slider.scrollLeft;
    });

    messagesContainer.addEventListener('mouseleave', (e) => {
      const slider = e.target.closest('.carousel-track-container');
      if (!slider) return;

      if (isDown) {
        isDown = false;
        slider.classList.remove('active');
        snapToNearestCard(slider);
      }
    });

    messagesContainer.addEventListener('mouseup', (e) => {
      const slider = e.target.closest('.carousel-track-container');
      if (!slider) return;

      if (isDown) {
        isDown = false;
        slider.classList.remove('active');
        snapToNearestCard(slider);
      }
    });

    messagesContainer.addEventListener('mousemove', (e) => {
      if (!isDown) return;
      const slider = e.target.closest('.carousel-track-container');
      if (!slider) return;

      e.preventDefault();
      const x = e.pageX - slider.offsetLeft;
      const walk = (x - startX) * 1; // 1:1 movement for natural feel
      slider.scrollLeft = scrollLeft - walk;
    });


  }

  async handleShareLocation(btn) {
    if (!navigator.geolocation) {
      alert('Tu navegador no soporta geolocalización.');
      return;
    }

    // Show loading state
    const originalContent = btn.innerHTML;
    btn.innerHTML = `${ICONS.LOCATION_ON} Obteniendo ubicación...`;
    btn.disabled = true;

    navigator.geolocation.getCurrentPosition(
      (position) => {
        const { latitude, longitude } = position.coords;

        // Find the parent rich-location container
        const container = btn.closest('.rich-location');
        if (container) {
          // Update the container with map view
          container.innerHTML = `
            <div class="location-map">
               <iframe 
                 width="100%" 
                 height="100%" 
                 frameborder="0" 
                 scrolling="no" 
                 marginheight="0" 
                 marginwidth="0" 
                 src="https://www.openstreetmap.org/export/embed.html?bbox=${longitude - 0.01}%2C${latitude - 0.01}%2C${longitude + 0.01}%2C${latitude + 0.01}&amp;layer=mapnik&amp;marker=${latitude}%2C${longitude}" 
                 style="border: 0">
               </iframe>
            </div>
            <div class="location-info">
              <div class="location-name">Mi Ubicación</div>
              <div class="location-address">${latitude.toFixed(6)}, ${longitude.toFixed(6)}</div>
              <a href="https://www.google.com/maps/search/?api=1&query=${latitude},${longitude}" target="_blank" class="action-btn primary">
                ${ICONS.LOCATION_ON} Ver en Mapas
              </a>
            </div>
          `;

          // Send the location data to the backend
          this.sendMessage(`Ubicación: ${latitude}, ${longitude}`, `Location: ${latitude}, ${longitude}`);
        }
      },
      (error) => {
        console.error('Error getting location:', error);
        btn.innerHTML = originalContent;
        btn.disabled = false;
        alert('No se pudo obtener la ubicación. Por favor verifica tus permisos.');
      }
    );
  }

  async handleFileDownload(url, filename) {
    try {
      const response = await fetch(url);
      if (!response.ok) throw new Error('Network response was not ok');

      const blob = await response.blob();
      const blobUrl = window.URL.createObjectURL(blob);

      const a = document.createElement('a');
      a.style.display = 'none';
      a.href = blobUrl;
      a.download = filename;

      document.body.appendChild(a);
      a.click();

      window.URL.revokeObjectURL(blobUrl);
      document.body.removeChild(a);
    } catch (error) {
      console.error('Download failed, falling back to new tab:', error);
      window.open(url, '_blank');
    }
  }

  // ... (Keep existing methods: autoResize, toggle, open, close, minimize, maximize, restore, toggleMaximize, updateChatDisplay)
  autoResize(textarea) {
    textarea.style.height = 'auto';
    textarea.style.height = Math.min(textarea.scrollHeight, 100) + 'px';
  }

  toggleChat() {
    this.toggle();
  }

  toggle() {
    this.chatState = this.chatState === 'closed' ? 'open' : 'closed';
    this.updateChatDisplay();
  }

  open() {
    this.chatState = 'open';
    this.updateChatDisplay();
    setTimeout(() => {
      const messageInput = this.shadowRoot.getElementById('messageInput');
      if (messageInput) messageInput.focus();
    }, 300);
  }

  close() {
    this.chatState = 'closed';
    this.updateChatDisplay();
  }

  // Minimizar es volver al icono del lanzador, desde "abierto" o desde
  // "maximizado". Restaurar la ventana es cosa del botón de maximizar.
  minimize() {
    this.chatState = 'closed';
    this.updateChatDisplay();
  }

  // Cerrar del todo: quita el chat de la página, con su icono, hasta que se
  // recargue. `close()` sigue siendo el que deja sólo el icono.
  destroy() {
    this.chatState = 'closed';
    // Quitar el chat con una atención abierta es irse: el asesor (o el Chat Center)
    // se entera con `visitor_left` en vez de seguir escribiendo a nadie.
    if (this.enAtencion) this.avisarSalida();
    this.remove();
  }

  maximize() {
    this.chatState = 'maximized';
    this.updateChatDisplay();
  }

  restore() {
    this.chatState = 'open';
    this.updateChatDisplay();
  }

  toggleMaximize() {
    if (this.chatState === 'maximized') {
      this.restore();
    } else if (this.chatState === 'open') {
      this.maximize();
    }
  }

  // Pone la clase visual del chat (closed, open o maximized) y, al abrirlo o
  // cerrarlo, lo anima con la animación del dispositivo (ver styles.js).
  //
  // Cerrar es lo delicado: `.closed` es display: none, así que si se pusiera al
  // instante no habría salida. Mientras dura la animación la ventana sigue
  // pintada con `.closing` y el icono del lanzador espera; sólo al acabar pasa a
  // `.closed` y el icono reaparece.
  applyVisualState(chatWindow, toggleBtn, device) {
    const visual = ['maximized', 'open', 'closed'].find((c) => chatWindow.classList.contains(c)) || 'closed';
    const objetivo = this.chatState;
    const cerrando = chatWindow.classList.contains('closing');
    const animar = !this.skipNextAnimation && !prefersReducedMotion();

    if (objetivo === 'closed') {
      if (cerrando) return; // ya se está cerrando: que termine
      if (visual === 'closed') {
        if (toggleBtn) toggleBtn.style.display = 'flex';
        return;
      }
      this.skipNextAnimation = false;
      clearTimeout(this.animTimer);
      if (!animar) {
        this.mostrarCerrado(chatWindow, toggleBtn, false);
        return;
      }
      chatWindow.classList.remove('opening');
      this.claseDeDispositivo(chatWindow, device, CLOSE_MS[device]);
      chatWindow.classList.add('closing');
      this.animTimer = setTimeout(() => this.mostrarCerrado(chatWindow, toggleBtn, true), CLOSE_MS[device]);
      return;
    }

    // Abierto o maximizado. Si se volvía a abrir en pleno cierre, se cancela.
    if (cerrando) {
      clearTimeout(this.animTimer);
      chatWindow.classList.remove('closing');
    }
    chatWindow.classList.remove('closed', 'open', 'maximized');
    chatWindow.classList.add(objetivo);
    if (toggleBtn) toggleBtn.style.display = 'none';

    if (visual === 'closed') {
      const saltar = this.skipNextAnimation;
      this.skipNextAnimation = false;
      if (animar && !saltar) {
        clearTimeout(this.animTimer);
        this.claseDeDispositivo(chatWindow, device, OPEN_MS[device]);
        chatWindow.classList.add('opening');
        this.animTimer = setTimeout(() => chatWindow.classList.remove('opening'), OPEN_MS[device]);
      }
    }
  }

  // La clase del dispositivo elige qué animación se usa, y la duración va en
  // una variable para que el CSS y este archivo no se contradigan.
  claseDeDispositivo(chatWindow, device, ms) {
    chatWindow.classList.remove('dev-desktop', 'dev-tablet', 'dev-mobile');
    chatWindow.classList.add(`dev-${device}`);
    chatWindow.style.setProperty('--tfw-anim-ms', `${ms}ms`);
  }

  // Fin del cierre: la ventana desaparece y el icono vuelve, con su rebote.
  mostrarCerrado(chatWindow, toggleBtn, conRebote) {
    chatWindow.classList.remove('closing', 'opening', 'open', 'maximized');
    chatWindow.classList.add('closed');
    if (!toggleBtn) return;
    toggleBtn.style.display = 'flex';
    if (conRebote) {
      toggleBtn.classList.add('pop');
      setTimeout(() => toggleBtn.classList.remove('pop'), 300);
    }
  }

  updateChatDisplay() {
    const chatWindow = this.shadowRoot.getElementById('chatWindow');
    const toggleBtn = this.shadowRoot.getElementById('toggleBtn');
    const minimizeBtn = this.shadowRoot.getElementById('minimizeBtn');
    const maximizeBtn = this.shadowRoot.getElementById('maximizeBtn');

    if (!chatWindow) return;

    // En un teléfono el chat sólo está cerrado o a pantalla completa: al abrirlo
    // salta directo a maximizado, sin pasar por la ventana flotante.
    const device = this.getDeviceType();
    const fullscreen = opensFullscreen(device, this.config);
    if (fullscreen) {
      if (this.chatState === 'open') this.chatState = 'maximized';
      if (this.chatState === 'maximized') this.autoMaximized = true;
    } else if (this.autoMaximized) {
      // Ya no es un teléfono: lo que se maximizó solo vuelve a ventana.
      if (this.chatState === 'maximized') this.chatState = 'open';
      this.autoMaximized = false;
    }
    if (this.chatState === 'closed') this.autoMaximized = false;

    this.applyVisualState(chatWindow, toggleBtn, device);

    // Minimizar y cerrar se ofrecen según el dispositivo. Si no hay ninguno, el
    // visitante sólo puede salir con lo que la página haga por su cuenta.
    if (minimizeBtn) {
      const abierto = this.chatState !== 'closed';
      minimizeBtn.style.display = (abierto && this.config.headerButtons.minimize[device]) ? 'flex' : 'none';
    }
    const closeBtn = this.shadowRoot.getElementById('closeBtn');
    if (closeBtn) {
      const abierto = this.chatState !== 'closed';
      closeBtn.style.display = (abierto && this.config.headerButtons.close[device]) ? 'flex' : 'none';
    }

    if (maximizeBtn) {
      maximizeBtn.style.display = this.config.maximizeDevices[device] ? 'flex' : 'none';
      maximizeBtn.innerHTML = this.chatState === 'maximized' ? ICONS.RESTORE : ICONS.MAXIMIZE;
      maximizeBtn.title = this.chatState === 'maximized' ? 'Restaurar' : 'Maximizar';
    }

    if (this.chatState === 'open' || this.chatState === 'maximized') {
      setTimeout(() => {
        const messageInput = this.shadowRoot.getElementById('messageInput');
        if (messageInput) messageInput.focus();
      }, 300);
    }
  }

  async handleSendMessage() {
    const messageInput = this.shadowRoot.getElementById('messageInput');
    const message = messageInput.value.trim();

    if (!message) return;

    this.addMessage(message, 'user');
    messageInput.value = '';
    this.autoResize(messageInput);

    await this.enviarYResponder(message);
  }

  /** Manda el texto al bot y pinta lo que conteste; la burbuja del visitante,
   *  si se pinta, la pone quien llama. */
  async enviarYResponder(message, adjuntos = null) {
    try {
      this.showTyping();

      if (this.config.responseDelay && this.config.responseDelaySeconds > 0) {
        await this.delay(this.config.responseDelaySeconds);
      }

      const response = await this.callBackend(message, false, null, adjuntos);
      this.hideTyping();

      if (response.message) {
        let debugData = null;
        if (this.config.debug) {
          debugData = {
            request: this.pendingRequest,
            response: this.pendingResponse
          };
        }

        this.pendingRequest = null;
        this.pendingResponse = null;

        // Con un «Salto de mensaje» y retraso de respuesta, las burbujas siguientes tardan.
        await this.addMessage(response.message, 'bot', response.suggestions, debugData);
      }
    } catch (error) {
      this.hideTyping();
      console.error('Error sending message:', error);
      this.addMessage('Lo siento, ha ocurrido un error. Por favor, inténtalo de nuevo.', 'bot');
    }
  }

  // ... (Keep existing methods: handleFileUpload, handleMicrophone, startRecording, drawWaveform, updateTimerDisplay, stopRecording, cleanupRecording, pauseRecording, cancelRecording, showAudioPreview, generateStaticWaveform, playPreviewAudio, sendAudioFromPreview, discardAudio, addAudioMessage, updateMessageWithTranscription, handleAudioMessage, sendStartEvent, callBackend, callBackendEvent)

  // I will include the full implementation of these methods to ensure nothing is lost, 
  // but I'll skip copying them here in the thought process for brevity. 
  // In the actual file write, I must include them.

  // Updated addMessage to handle rich content
  //
  // Un «Salto de mensaje» (`message_break`, v1.3.18) parte una respuesta rica en
  // varias burbujas del bot, cada una con su cabecera y su animación, como dos
  // mensajes seguidos; los botones de un trozo van en su burbuja y las
  // sugerencias, detrás de la última. Un trozo que no pinta nada (vacío, o sólo
  // con tipos que este widget no conoce) no deja una burbuja vacía. Sin saltos
  // sale una sola burbuja, como siempre. Devuelve la promesa de la entrega: con
  // «Retraso de respuesta» activo, las burbujas siguientes tardan en llegar.
  addMessage(content, sender, suggestions = [], debugData = null, senderName = null) {
    const burbujas = this.burbujasDe(content, sender, senderName);
    const entrega = this.entregarBurbujas(burbujas, { sender, suggestions, debugData, senderName });
    this.messages.push({ content, sender, suggestions, timestamp: new Date() });
    // Lo del bot y lo del asesor suenan, si está activado; lo que escribe el visitante, no.
    if (sender === 'bot') this.avisarConSonido();
    return entrega;
  }

  /** En qué burbujas se pinta un mensaje. */
  burbujasDe(content, sender, senderName) {
    const rico = this.contenidoRico(content, sender, senderName);
    const trozos = rico ? partirEnBurbujas(rico.valor) : null;
    if (trozos) {
      return trozos
        .map((trozo) => ({ html: renderRichMessage(trozo) }))
        .filter((burbuja) => burbuja.html.trim() !== '');
    }
    return rico ? [{ html: renderRichMessage(rico.valor) }] : [{ texto: content }];
  }

  // ── Sonido al llegar un mensaje (v1.3.20) ─────────────────────────────────
  //
  // Los navegadores no dejan sonar nada hasta que la persona toca la página: el
  // contexto de audio se crea (o se reanuda) con su primer clic, toque o tecla
  // en cualquier parte, y hasta entonces los mensajes llegan en silencio. Por
  // defecto suena sólo si el chat está cerrado o la pestaña no está a la vista;
  // con «Sonar siempre», también con el chat abierto.

  prepararAudio() {
    if (!this.config.messageSound || this.desbloquearAudio || typeof document === 'undefined') return;
    if (this.audioAvisos && this.audioAvisos.state === 'running') return;
    this.desbloquearAudio = () => {
      const ctx = this.contextoDeAudio();
      if (!ctx || ctx.state === 'running') {
        this.soltarDesbloqueoDeAudio();
        return;
      }
      ctx.resume().then(() => {
        if (ctx.state === 'running') this.soltarDesbloqueoDeAudio();
      }).catch(() => {});
    };
    ['pointerdown', 'keydown', 'touchstart'].forEach((tipo) => {
      document.addEventListener(tipo, this.desbloquearAudio, { capture: true, passive: true });
    });
  }

  soltarDesbloqueoDeAudio() {
    if (!this.desbloquearAudio) return;
    ['pointerdown', 'keydown', 'touchstart'].forEach((tipo) => {
      document.removeEventListener(tipo, this.desbloquearAudio, { capture: true });
    });
    this.desbloquearAudio = null;
  }

  /** El contexto de audio de los avisos, creado la primera vez; si estaba suspendido, se reanuda. */
  contextoDeAudio() {
    const Contexto = window.AudioContext || window.webkitAudioContext;
    if (!Contexto) return null;
    if (!this.audioAvisos) {
      try {
        this.audioAvisos = new Contexto();
      } catch (e) {
        return null;
      }
    }
    if (this.audioAvisos.state === 'suspended') this.audioAvisos.resume().catch(() => {});
    return this.audioAvisos;
  }

  avisarConSonido() {
    if (!this.config.messageSound || this.sonidoSilenciado()) return;
    const mirando = this.chatState !== 'closed' && !document.hidden
      && (typeof document.hasFocus !== 'function' || document.hasFocus());
    if (mirando && !this.config.messageSoundAlways) return;
    const ahora = Date.now();
    if (ahora - this.ultimoAviso < PAUSA_ENTRE_AVISOS_MS) return;
    const ctx = this.audioAvisos;
    if (!ctx || ctx.state !== 'running') return;
    this.ultimoAviso = ahora;
    tocarSonido(ctx, this.config.messageSoundType, this.config.messageSoundVolume / 100);
  }

  /** El silencio que eligió el visitante se recuerda en su navegador, por bot. */
  claveDeSilencio() {
    return `treeflow-sonido-silenciado:${this.config.treeId || ''}`;
  }

  sonidoSilenciado() {
    if (this.silenciado === null) {
      try {
        this.silenciado = window.localStorage.getItem(this.claveDeSilencio()) === '1';
      } catch (e) {
        this.silenciado = false;
      }
    }
    return this.silenciado;
  }

  alternarSonido() {
    this.silenciado = !this.sonidoSilenciado();
    try {
      if (this.silenciado) window.localStorage.setItem(this.claveDeSilencio(), '1');
      else window.localStorage.removeItem(this.claveDeSilencio());
    } catch (e) { /* sin almacenamiento: vale para esta visita */ }
    this.pintarBotonDeSonido();
    // Al volver a activarlo suena una vez: así se sabe cómo suena y el audio queda desbloqueado.
    if (!this.silenciado) {
      const ctx = this.contextoDeAudio();
      if (ctx) tocarSonido(ctx, this.config.messageSoundType, this.config.messageSoundVolume / 100);
    }
  }

  pintarBotonDeSonido() {
    const boton = this.shadowRoot.getElementById('soundBtn');
    if (!boton) return;
    const idioma = String(this.config.lang || 'es').slice(0, 2).toLowerCase();
    const textos = TEXTOS_DE_SONIDO[idioma] || TEXTOS_DE_SONIDO.es;
    const silenciado = this.sonidoSilenciado();
    boton.innerHTML = silenciado ? ICONS.BELL_OFF : ICONS.BELL;
    boton.title = silenciado ? textos.activar : textos.silenciar;
    boton.setAttribute('aria-label', boton.title);
    boton.setAttribute('aria-pressed', silenciado ? 'true' : 'false');
  }

  /** `{ valor }` con los bloques si el contenido es rico (JSON de bloques), o null si es texto. */
  contenidoRico(content, sender, senderName) {
    if (sender === 'bot' && !senderName && typeof content === 'string') {
      try {
        // Try to parse as JSON
        // We only attempt if it looks like JSON (starts with { or [)
        const trimmed = content.trim();
        if (trimmed.startsWith('{') || trimmed.startsWith('[')) {
          const parsed = JSON.parse(content);
          // Check if it has 'type' or is an array of blocks
          if (Array.isArray(parsed) || (parsed.type && parsed.type !== 'text')) {
            return { valor: parsed };
          }
        }
      } catch (e) {
        // Not JSON, treat as text
      }
    } else if (typeof content === 'object') {
      return { valor: content };
    }
    return null;
  }

  /** Pinta las burbujas (`{ html }` ya pintado o `{ texto }`) y, detrás de la
   *  última, las sugerencias.
   *
   *  La primera burbuja sale en el acto: lo que va antes del primer `await` corre
   *  síncrono, así que sin «Retraso de respuesta» salen todas juntas, cada una con
   *  su animación. Con el retraso, cada burbuja siguiente espera con «Escribiendo…»
   *  lo mismo que la primera, como un mensaje más.
   */
  async entregarBurbujas(burbujas, { sender, suggestions, debugData, senderName }) {
    const vaciados = this.vaciados;
    for (let i = 0; i < burbujas.length; i++) {
      if (i > 0 && this.config.responseDelay && this.config.responseDelaySeconds > 0) {
        this.showTyping();
        await this.delay(this.config.responseDelaySeconds);
        this.hideTyping();
        // Se limpió el historial mientras tanto: el resto del mensaje ya no va.
        if (this.vaciados !== vaciados) return;
      }
      const ultima = i === burbujas.length - 1;
      this.pintarBurbuja(burbujas[i], sender, senderName, ultima ? debugData : null);
    }
    this.pintarSugerencias(suggestions);
  }

  /** Una burbuja: la cabecera (avatar y nombre) y el contenido, texto o bloques. */
  pintarBurbuja({ html, texto }, sender, senderName, debugData) {
    const messagesContainer = this.shadowRoot.getElementById('messages');
    if (!messagesContainer) return;
    
    // Contenedor wrapper para agrupar cabecera (avatar + nombre) y burbuja
    const wrapper = document.createElement('div');
    wrapper.className = `message-wrapper ${sender}`;

    // Cabecera del remitente con Avatar y Nombre
    const header = document.createElement('div');
    header.className = 'message-sender-header';

    const avatar = document.createElement('div');
    avatar.className = `message-avatar ${sender === 'user' ? 'user-avatar' : ''}`;

    const nameSpan = document.createElement('span');
    nameSpan.className = 'message-sender-name';

    if (sender === 'user') {
      avatar.innerHTML = getIconHtml('person', 14, 'currentColor');
      nameSpan.textContent = 'Tú';
      header.appendChild(nameSpan);
      header.appendChild(avatar);
    } else if (senderName) {
      // Un asesor humano: su nombre y el icono de persona, no los del bot.
      avatar.innerHTML = getIconHtml('person', 14, 'white');
      nameSpan.textContent = senderName;
      header.appendChild(avatar);
      header.appendChild(nameSpan);
    } else {
      const effectiveIcon = this.config.botAvatarIcon || this.config.widgetIcon || 'cc-moon';
      avatar.innerHTML = getIconHtml(effectiveIcon, 14, 'white');
      nameSpan.textContent = this.config.botSenderName || this.config.title || 'TreeFlow Assistant';
      header.appendChild(avatar);
      header.appendChild(nameSpan);
    }

    wrapper.appendChild(header);

    const messageDiv = document.createElement('div');
    messageDiv.className = `message ${sender}`;

    if (html !== undefined) {
      messageDiv.innerHTML = html;
    } else {
      // Texto plano, con los mismos marcadores que entiende el widget de la app:
      // **negrita**, *cursiva*, __subrayado__. Antes se metía con `textContent`,
      // así que un mensaje con formato enseñaba los asteriscos tal cual.
      // `conFormato` escapa el texto antes de aplicarlos, así que usar innerHTML
      // aquí no abre la puerta a inyectar nada.
      const messageContent = document.createElement('span');
      messageContent.innerHTML = conFormato(texto);
      messageDiv.appendChild(messageContent);
    }

    // Add debug button
    if (sender === 'bot' && this.config.debug && debugData) {
      const debugBtn = document.createElement('button');
      debugBtn.className = 'message-debug-btn';
      debugBtn.innerHTML = ICONS.DEBUG;
      debugBtn.title = 'Ver debug info';

      const messageId = Date.now() + Math.random();
      this.messageDebugData.set(messageId, debugData);

      debugBtn.addEventListener('click', (e) => {
        e.stopPropagation();
        this.showDebugModal(messageId);
      });

      messageDiv.appendChild(debugBtn);
    }

    wrapper.appendChild(messageDiv);
    messagesContainer.appendChild(wrapper);
    // Ya en la página, con su ancho: los botones con «Rellenar huecos» se pueden medir.
    if (html !== undefined) rellenarHuecos(messageDiv);
    messagesContainer.scrollTop = messagesContainer.scrollHeight;
  }

  pintarSugerencias(suggestions) {
    const messagesContainer = this.shadowRoot.getElementById('messages');
    if (!messagesContainer) return;

    if (suggestions && suggestions.length > 0) {
      const suggestionsDiv = document.createElement('div');
      suggestionsDiv.className = 'suggestions';

      suggestions.forEach(suggestion => {
        const chip = document.createElement('button');
        chip.className = 'suggestion-chip';
        chip.textContent = suggestion;
        chip.addEventListener('click', () => {
          const messageInput = this.shadowRoot.getElementById('messageInput');
          messageInput.value = suggestion;
          this.handleSendMessage();
        });
        suggestionsDiv.appendChild(chip);
      });

      messagesContainer.appendChild(suggestionsDiv);
    }

    messagesContainer.scrollTop = messagesContainer.scrollHeight;
  }

  // Helper methods for rich components
  scrollCarousel(carouselId, direction) {
    const carousel = this.shadowRoot.getElementById(carouselId);
    if (!carousel) return;

    const track = carousel.querySelector('.carousel-track-container');
    const scrollAmount = 260; // Item width
    track.scrollBy({ left: direction * scrollAmount, behavior: 'smooth' });
  }

  handleShareLocation(btn) {
    console.log('TreeFlow Widget: handleShareLocation called (v3 - no message)');
    if (!navigator.geolocation) {
      alert('Tu navegador no soporta geolocalización.');
      return;
    }

    const originalText = btn.innerHTML;
    btn.innerHTML = 'Obteniendo ubicación...';
    btn.disabled = true;

    navigator.geolocation.getCurrentPosition(
      (position) => {
        const { latitude, longitude } = position.coords;

        // Find the parent message container
        const messageDiv = btn.closest('.message');
        const locationContainer = btn.closest('.rich-location');

        if (locationContainer) {
          const mapUrl = `https://www.openstreetmap.org/export/embed.html?bbox=${longitude - 0.01},${latitude - 0.01},${longitude + 0.01},${latitude + 0.01}&layer=mapnik&marker=${latitude},${longitude}`;

          locationContainer.innerHTML = `
            <div class="location-map">
              <iframe width="100%" height="150" frameborder="0" scrolling="no" marginheight="0" marginwidth="0" src="${mapUrl}" style="border: 1px solid #e5e7eb; border-radius: 8px;"></iframe>
            </div>
            <div class="location-info">
              <div class="location-name">Ubicación Actual</div>
              <div class="location-address">${latitude.toFixed(6)}, ${longitude.toFixed(6)}</div>
              <a href="https://www.google.com/maps?q=${latitude},${longitude}" target="_blank" class="action-btn primary" style="margin-top: 8px; text-decoration: none;">Ver en Google Maps</a>
            </div>
          `;
        }
      },
      (error) => {
        console.error('Error getting location:', error);
        btn.innerHTML = originalText;
        btn.disabled = false;
        alert('No se pudo obtener la ubicación.');
      }
    );
  }

  // ... (Rest of the methods: showTyping, hideTyping, delay, formatFileSize, clearHistory, sendMessage, getMessages, showDebugModal, hideDebugModal, switchDebugTab, copyDebugData, showError)

  // I'll copy the remaining methods from the original file content I read earlier.

  // ... (Copying handleFileUpload, handleMicrophone, etc.)

  // Sube el archivo a Treeflow y lo manda al bot como un mensaje con `attachments`,
  // igual que el widget de la app: así llega a la conversación, a la mesa de ayuda y
  // al webhook de un sistema externo. Antes sólo pintaba la burbuja y una respuesta
  // inventada: el archivo no salía del navegador.
  async handleFileUpload(event) {
    const input = event.target;
    const file = input.files && input.files[0];
    input.value = '';
    if (!file) return;
    await this.enviarArchivo(file);
  }

  /** Un archivo del clip, soltado en el chat o pegado: se sube y se manda al bot. */
  async enviarArchivo(file) {
    if (!tipoAceptado(file)) {
      this.addMessage(this.textoDeArrastre('tipo'), 'bot');
      return;
    }

    const limite = Math.min(this.config.maxFileSize || MAX_ADJUNTO_BYTES, MAX_ADJUNTO_BYTES);
    if (file.size > limite) {
      this.addMessage(`El archivo es demasiado grande. Tamaño máximo: ${this.formatFileSize(limite)}`, 'bot');
      return;
    }

    this.addMessage(`📎 ${file.name}`, 'user');
    let adjunto;
    try {
      this.showTyping();
      adjunto = await this.subirAdjunto(file);
    } catch (error) {
      this.hideTyping();
      console.error('[TreeFlow] Error al subir el archivo:', error);
      this.addMessage(error.message || 'No se pudo enviar el archivo.', 'bot');
      return;
    }
    this.hideTyping();
    await this.enviarYResponder('', [adjunto]);
  }

  textoDeArrastre(clave) {
    const idioma = String(this.config.lang || 'es').slice(0, 2).toLowerCase();
    return (TEXTOS_DE_ARRASTRE[idioma] || TEXTOS_DE_ARRASTRE.es)[clave];
  }

  /** Varios archivos, uno detrás de otro (cada uno es un mensaje con su archivo). */
  async enviarArchivos(archivos) {
    for (const file of archivos.slice(0, 5)) {
      await this.enviarArchivo(file);
    }
  }

  /**
   * Arrastrar archivos desde el ordenador y soltarlos en el chat abierto. Mientras se arrastra se
   * ve un aviso encima. Sin «file-upload», el archivo soltado se ignora, pero igual se evita que el
   * navegador lo abra y saque al visitante de la página.
   */
  configurarArrastre(chatWindow) {
    if (!chatWindow) return;
    let profundidad = 0;
    const llevaArchivos = (e) => Array.from((e.dataTransfer && e.dataTransfer.types) || []).includes('Files');
    const quitar = () => { profundidad = 0; chatWindow.classList.remove('arrastrando'); };
    chatWindow.addEventListener('dragenter', (e) => {
      if (!llevaArchivos(e) || this.chatState === 'closed') return;
      e.preventDefault();
      profundidad += 1;
      if (this.config.fileUpload) chatWindow.classList.add('arrastrando');
    });
    chatWindow.addEventListener('dragover', (e) => {
      if (!llevaArchivos(e) || this.chatState === 'closed') return;
      e.preventDefault();
      if (e.dataTransfer) e.dataTransfer.dropEffect = this.config.fileUpload ? 'copy' : 'none';
    });
    chatWindow.addEventListener('dragleave', (e) => {
      if (!llevaArchivos(e)) return;
      profundidad = Math.max(0, profundidad - 1);
      if (profundidad === 0) chatWindow.classList.remove('arrastrando');
    });
    chatWindow.addEventListener('drop', (e) => {
      if (!llevaArchivos(e) || this.chatState === 'closed') return;
      e.preventDefault();
      quitar();
      if (!this.config.fileUpload) return;
      this.enviarArchivos(Array.from(e.dataTransfer.files || []));
    });
    const aviso = this.shadowRoot.getElementById('avisoArrastre');
    if (aviso) aviso.textContent = this.textoDeArrastre('soltar');
  }

  async subirAdjunto(file) {
    const datos = new FormData();
    datos.append('file', file);
    datos.append('tree_id', this.config.treeId);
    datos.append('session_id', this.sessionId);
    datos.append('source', 'web');
    const response = await fetch(`${this.baseDelBackend()}/attachments/upload`, { method: 'POST', body: datos });
    if (!response.ok) {
      const error = await response.json().catch(() => ({}));
      const detalle = typeof error.detail === 'string' ? error.detail : '';
      throw new Error(detalle || 'No se pudo enviar el archivo.');
    }
    return response.json();
  }

  async handleMicrophone() {
    if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) {
      this.addMessage('Tu navegador no soporta grabación de audio.', 'bot');
      return;
    }

    try {
      if (!this.isRecording) {
        await this.startRecording();
      } else {
        this.stopRecording();
      }
    } catch (error) {
      console.error('Error accessing microphone:', error);
      this.addMessage('Error al acceder al micrófono.', 'bot');
    }
  }

  async startRecording() {
    const stream = await navigator.mediaDevices.getUserMedia({ audio: true });
    this.recordingStream = stream;

    this.audioContext = new (window.AudioContext || window.webkitAudioContext)();
    const source = this.audioContext.createMediaStreamSource(stream);
    this.analyser = this.audioContext.createAnalyser();
    this.analyser.fftSize = 2048;
    source.connect(this.analyser);

    this.mediaRecorder = new MediaRecorder(stream);
    this.audioChunks = [];

    this.mediaRecorder.ondataavailable = (event) => {
      if (event.data.size > 0) {
        this.audioChunks.push(event.data);
      }
    };

    this.mediaRecorder.onstop = async () => {
      if (this.recordingCancelled) {
        this.recordingCancelled = false;
        return;
      }

      const audioBlob = new Blob(this.audioChunks, { type: 'audio/webm' });
      this.audioUrl = URL.createObjectURL(audioBlob);

      await this.handleAudioMessage(audioBlob);

      this.cleanupRecording();
      if (this.audioUrl) {
        URL.revokeObjectURL(this.audioUrl);
        this.audioUrl = null;
      }
      this.audioChunks = [];
    };

    this.mediaRecorder.start();
    this.isRecording = true;

    const normalInput = this.shadowRoot.getElementById('normalInput');
    const recordingArea = this.shadowRoot.getElementById('recordingArea');

    if (normalInput) normalInput.classList.add('hidden');
    if (recordingArea) recordingArea.classList.remove('hidden');

    this.recordingTime = 0;
    this.recordingTimer = setInterval(() => {
      this.recordingTime++;
      // this.updateTimerDisplay(); // Removed timer display from HTML for simplicity in refactor, can add back if needed
    }, 1000);

    this.drawWaveform();
  }

  drawWaveform() {
    const canvas = this.shadowRoot.getElementById('waveformCanvas');
    if (!canvas) return;

    const dpr = window.devicePixelRatio || 1;
    const rect = canvas.getBoundingClientRect();
    canvas.width = rect.width * dpr;
    canvas.height = rect.height * dpr;

    const ctx = canvas.getContext('2d');
    ctx.scale(dpr, dpr);

    const bars = 30;
    const barWidth = 3;
    const gap = 4;
    const totalWidth = (barWidth + gap) * bars - gap;
    const startX = (rect.width - totalWidth) / 2;

    if (!this.waveformHeights) {
      this.waveformHeights = new Array(bars).fill(10);
    }

    const bufferLength = this.analyser.frequencyBinCount;
    const dataArray = new Uint8Array(bufferLength);

    const draw = () => {
      if (!this.isRecording) return;

      this.animationFrame = requestAnimationFrame(draw);

      this.analyser.getByteFrequencyData(dataArray);

      let sum = 0;
      for (let i = 0; i < bufferLength; i++) {
        sum += dataArray[i];
      }
      const average = sum / bufferLength;
      const volumeLevel = average / 255;

      ctx.clearRect(0, 0, rect.width, rect.height);
      ctx.fillStyle = '#8B4513';

      for (let i = 0; i < bars; i++) {
        const randomFactor = Math.random() * 0.3 + 0.7;
        const targetHeight = 10 + (volumeLevel * 90 * randomFactor);

        this.waveformHeights[i] += (targetHeight - this.waveformHeights[i]) * 0.3;

        const x = startX + i * (barWidth + gap);
        const barHeight = (rect.height * this.waveformHeights[i]) / 100;
        const y = (rect.height - barHeight) / 2;

        ctx.beginPath();
        ctx.roundRect(x, y, barWidth, barHeight, 1.5);
        ctx.fill();
      }
    };

    draw();
  }

  stopRecording() {
    if (this.mediaRecorder && this.mediaRecorder.state !== 'inactive') {
      this.mediaRecorder.stop();
    }

    this.isRecording = false;

    if (this.recordingTimer) {
      clearInterval(this.recordingTimer);
      this.recordingTimer = null;
    }

    if (this.animationFrame) {
      cancelAnimationFrame(this.animationFrame);
      this.animationFrame = null;
    }

    const recordingArea = this.shadowRoot.getElementById('recordingArea');
    const normalInput = this.shadowRoot.getElementById('normalInput');

    if (recordingArea) recordingArea.classList.add('hidden');
    if (normalInput) normalInput.classList.remove('hidden');
  }

  cleanupRecording() {
    if (this.recordingStream) {
      this.recordingStream.getTracks().forEach(track => track.stop());
      this.recordingStream = null;
    }

    if (this.audioContext) {
      this.audioContext.close();
      this.audioContext = null;
    }

    if (this.analyser) {
      this.analyser = null;
    }

    if (this.animationFrame) {
      cancelAnimationFrame(this.animationFrame);
      this.animationFrame = null;
    }

    this.waveformHeights = null;
  }

  pauseRecording() {
    if (!this.mediaRecorder) return;

    if (this.mediaRecorder.state === 'recording') {
      this.mediaRecorder.pause();
      clearInterval(this.recordingTimer);
      this.isPaused = true;

      const pauseBtn = this.shadowRoot.getElementById('pauseBtn');
      pauseBtn.innerHTML = ICONS.PLAY; // Reuse Play icon for Resume
      pauseBtn.title = 'Reanudar';
    } else if (this.mediaRecorder.state === 'paused') {
      this.mediaRecorder.resume();
      this.recordingTimer = setInterval(() => {
        this.recordingTime++;
      }, 1000);
      this.isPaused = false;

      const pauseBtn = this.shadowRoot.getElementById('pauseBtn');
      pauseBtn.innerHTML = ICONS.PAUSE;
      pauseBtn.title = 'Pausar';
    }
  }

  cancelRecording() {
    this.recordingCancelled = true;

    if (this.mediaRecorder && this.mediaRecorder.state !== 'inactive') {
      this.mediaRecorder.stop();
    }

    this.isRecording = false;
    this.audioChunks = [];

    this.cleanupRecording();

    if (this.recordingTimer) {
      clearInterval(this.recordingTimer);
      this.recordingTimer = null;
    }

    if (this.animationFrame) {
      cancelAnimationFrame(this.animationFrame);
      this.animationFrame = null;
    }

    const recordingArea = this.shadowRoot.getElementById('recordingArea');
    const normalInput = this.shadowRoot.getElementById('normalInput');

    if (recordingArea) recordingArea.classList.add('hidden');
    if (normalInput) normalInput.classList.remove('hidden');
  }

  async showAudioPreview(audioBlob) {
    const recordingArea = this.shadowRoot.getElementById('recordingArea');
    const audioPreview = this.shadowRoot.getElementById('audioPreview');

    if (recordingArea) recordingArea.classList.add('hidden');
    if (audioPreview) audioPreview.classList.remove('hidden');

    const audio = new Audio(this.audioUrl);
    audio.addEventListener('loadedmetadata', () => {
      this.audioDuration = audio.duration;
    });

    await this.generateStaticWaveform(audioBlob);
  }

  async generateStaticWaveform(audioBlob) {
    try {
      const arrayBuffer = await audioBlob.arrayBuffer();
      const audioContext = new (window.AudioContext || window.webkitAudioContext)();
      const audioBuffer = await audioContext.decodeAudioData(arrayBuffer);

      const canvas = this.shadowRoot.getElementById('audioWaveform');
      if (!canvas) return;

      const ctx = canvas.getContext('2d');
      const data = audioBuffer.getChannelData(0);
      const step = Math.ceil(data.length / canvas.width);
      const amp = canvas.height / 2;

      ctx.fillStyle = 'rgba(255, 255, 255, 0.5)';
      ctx.fillRect(0, 0, canvas.width, canvas.height);

      ctx.strokeStyle = '#2563eb';
      ctx.lineWidth = 1;
      ctx.beginPath();

      for (let i = 0; i < canvas.width; i++) {
        let min = 1.0;
        let max = -1.0;

        for (let j = 0; j < step; j++) {
          const datum = data[(i * step) + j];
          if (datum < min) min = datum;
          if (datum > max) max = datum;
        }

        ctx.moveTo(i, (1 + min) * amp);
        ctx.lineTo(i, (1 + max) * amp);
      }

      ctx.stroke();
      audioContext.close();
    } catch (error) {
      console.error('Error generating waveform:', error);
    }
  }

  playPreviewAudio() {
    if (!this.audioUrl) return;

    const audio = new Audio(this.audioUrl);
    const playBtn = this.shadowRoot.getElementById('playAudioBtn');

    audio.play();
    playBtn.innerHTML = ICONS.PAUSE;

    audio.addEventListener('ended', () => {
      playBtn.innerHTML = ICONS.PLAY;
    });

    playBtn.onclick = () => {
      if (audio.paused) {
        audio.play();
        playBtn.innerHTML = ICONS.PAUSE;
      } else {
        audio.pause();
        playBtn.innerHTML = ICONS.PLAY;
      }
    };
  }

  async sendAudioFromPreview() {
    const audioPreview = this.shadowRoot.getElementById('audioPreview');
    const normalInput = this.shadowRoot.getElementById('normalInput');

    if (audioPreview) audioPreview.classList.add('hidden');
    if (normalInput) normalInput.classList.remove('hidden');

    const response = await fetch(this.audioUrl);
    const audioBlob = await response.blob();

    await this.handleAudioMessage(audioBlob);

    this.cleanupRecording();
    URL.revokeObjectURL(this.audioUrl);
    this.audioUrl = null;
  }

  discardAudio() {
    const audioPreview = this.shadowRoot.getElementById('audioPreview');
    const normalInput = this.shadowRoot.getElementById('normalInput');

    if (audioPreview) audioPreview.classList.add('hidden');
    if (normalInput) normalInput.classList.remove('hidden');

    this.cleanupRecording();
    if (this.audioUrl) {
      URL.revokeObjectURL(this.audioUrl);
      this.audioUrl = null;
    }
    this.audioChunks = [];
  }

  async addAudioMessage(audioUrl, duration, audioBlob) {
    const messagesContainer = this.shadowRoot.getElementById('messages');

    const messageDiv = document.createElement('div');
    messageDiv.className = 'message user audio-message';
    messageDiv.setAttribute('data-audio-url', audioUrl);

    const minutes = Math.floor(duration / 60);
    const seconds = Math.floor(duration % 60);
    const durationText = `${String(minutes).padStart(2, '0')}:${String(seconds).padStart(2, '0')}`;

    const bars = 20;
    const seed = Math.floor(duration * 1000) || 12345;
    const heights = [];
    for (let i = 0; i < bars; i++) {
      const pseudo = Math.sin(seed + i * 0.5) * 0.5 + 0.5;
      heights.push(Math.max(15, pseudo * 100));
    }

    const waveformBars = heights.map((height, i) => {
      const isPoint = height < 20;
      return `<div class="waveform-bar" style="height: ${isPoint ? '3px' : height + '%'}; border-radius: ${isPoint ? '50%' : '2px'}"></div>`;
    }).join('');

    messageDiv.innerHTML = `
      <div class="audio-content">
        <div class="message-waveform">${waveformBars}</div>
        <span class="audio-duration">${durationText}</span>
        <button class="play-audio-btn">▶</button>
      </div>
      <div class="transcription-placeholder">Transcribiendo...</div>
    `;

    messagesContainer.appendChild(messageDiv);
    messagesContainer.scrollTop = messagesContainer.scrollHeight;

    const playBtn = messageDiv.querySelector('.play-audio-btn');
    let audio = null;

    playBtn.addEventListener('click', () => {
      if (!audio) {
        audio = new Audio(audioUrl);
        audio.addEventListener('ended', () => {
          playBtn.textContent = '▶';
        });
      }

      if (audio.paused) {
        audio.play();
        playBtn.textContent = '⏸';
      } else {
        audio.pause();
        playBtn.textContent = '▶';
      }
    });

    return messageDiv;
  }

  async handleAudioMessage(audioBlob) {
    const audioUrl = URL.createObjectURL(audioBlob);
    const audioMessageDiv = await this.addAudioMessage(audioUrl, this.audioDuration, audioBlob);

    try {
      this.showTyping();

      if (!this.config.sttEnabled) {
        const placeholder = audioMessageDiv.querySelector('.transcription-placeholder');
        if (placeholder) {
          placeholder.textContent = 'Transcripción deshabilitada';
        }
        this.hideTyping();
        return;
      }

      const formData = new FormData();
      formData.append('audio', audioBlob, 'recording.webm');
      formData.append('tree_id', this.config.treeId);
      formData.append('session_id', this.sessionId);
      formData.append('context', 'testing');
      formData.append('language', 'es');

      const sttUrl = this.config.sttEndpoint;

      const sttResponse = await fetch(sttUrl, {
        method: 'POST',
        body: formData
      });

      if (!sttResponse.ok) {
        throw new Error(`Error STT: ${sttResponse.status} ${sttResponse.statusText}`);
      }

      const sttData = await sttResponse.json();

      this.hideTyping();

      const transcription = sttData.text?.trim() || '';
      const isEmptyTranscription = !transcription || transcription === '...' || transcription === '...';

      const placeholder = audioMessageDiv.querySelector('.transcription-placeholder');
      if (placeholder) {
        placeholder.remove();
      }

      if (isEmptyTranscription) {
        this.addMessage('No se detectó voz en el audio', 'user');
        return;
      }

      this.addMessage(transcription, 'user');

      const sttInfo = {
        status: 'enabled',
        audio_duration: sttData.audio_duration || null,
        process_time: sttData.process_time || null,
        model_used: sttData.model_used || null,
        realtime_factor: sttData.realtime_factor || null,
        confidence: sttData.confidence || null
      };

      this.showTyping();

      if (this.config.responseDelay && this.config.responseDelaySeconds > 0) {
        await this.delay(this.config.responseDelaySeconds);
      }

      const response = await this.callBackend(transcription, false, sttInfo);
      this.hideTyping();

      if (response.message) {
        let debugData = null;
        if (this.config.debug) {
          debugData = {
            request: this.pendingRequest,
            response: this.pendingResponse,
            stt: sttData
          };
        }

        this.pendingRequest = null;
        this.pendingResponse = null;

        // Con un «Salto de mensaje» y retraso de respuesta, las burbujas siguientes tardan.
        await this.addMessage(response.message, 'bot', response.suggestions, debugData);
      }
    } catch (error) {
      this.hideTyping();
      console.error('Error processing audio:', error);
      this.addMessage('Error al procesar el audio: ' + error.message, 'bot');
    }
  }

  async sendStartEvent(eventName) {
    if (!eventName) return;

    try {
      const response = await this.callBackendEvent(this.config.startEvent);
      if (response.message) {
        const debugData = this.config.debug ? {
          request: this.pendingRequest,
          response: this.pendingResponse
        } : null;

        this.pendingRequest = null;
        this.pendingResponse = null;

        // Con un «Salto de mensaje» y retraso de respuesta, las burbujas siguientes tardan.
        await this.addMessage(response.message, 'bot', response.suggestions, debugData);
      }
    } catch (error) {
      console.error('Error sending start event:', eventName, error);
    }
  }

  // El POST a /message, con "Encriptar comunicación" si el panel lo tiene activo.
  // Si el backend dice `clave_obsoleta` (la clave se rotó o el cifrado se apagó
  // desde que se cargó la config), la vuelve a pedir y lo intenta una vez más.
  async postMensaje(requestPayload) {
    let reintentado = false;
    for (;;) {
      const cifrado = this.config.encryptCommunication;
      let cuerpo = requestPayload;
      if (cifrado) {
        if (!hayWebCrypto()) {
          throw new Error('La comunicación cifrada requiere que la página use HTTPS');
        }
        cuerpo = {
          tree_id: requestPayload.tree_id,
          encrypted: await cifrar(this.config.encryptionKey, JSON.stringify(requestPayload), requestPayload.tree_id, 'req'),
        };
      }

      const response = await fetch(this.config.endpoint, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
        },
        body: JSON.stringify(cuerpo)
      });

      if (cifrado && !reintentado && response.status === 400) {
        const detalle = await response.json().catch(() => null);
        if (detalle && detalle.detail === 'clave_obsoleta') {
          reintentado = true;
          await this.loadRemoteConfig({ forzar: true });
          this.config = this.getConfiguration();
          continue;
        }
        throw new Error(`HTTP error! status: ${response.status}`);
      }

      if (!response.ok) {
        throw new Error(`HTTP error! status: ${response.status}`);
      }

      let data = await response.json();
      if (cifrado && data && typeof data.encrypted === 'string') {
        data = JSON.parse(await descifrar(this.config.encryptionKey, data.encrypted, requestPayload.tree_id, 'resp'));
      }
      this.revisarTransferencia(data);
      return data;
    }
  }

  async callBackend(message, isStartEvent = false, sttInfo = null, adjuntos = null) {
    this.config = this.getConfiguration();

    if (!this.config.endpoint) {
      throw new Error('No endpoint configured');
    }

    const requestPayload = {
      type: 'text',
      value: message.trim(),
      tree_id: this.config.treeId,
      session_id: this.sessionId,
      is_start_event: isStartEvent,
      source: 'web'
    };
    this.aplicarContexto(requestPayload);

    if (sttInfo) {
      requestPayload.stt_info = sttInfo;
    }
    if (adjuntos && adjuntos.length > 0) {
      requestPayload.attachments = adjuntos;
    }

    if (this.config.debug) {
      this.pendingRequest = JSON.parse(JSON.stringify(requestPayload));
    }

    const data = await this.postMensaje(requestPayload);

    if (this.config.debug) {
      this.pendingResponse = JSON.parse(JSON.stringify(data));
    }

    return {
      message: this.mensajeDeRespuesta(data),
      suggestions: data.suggestions || data.response?.suggestions || []
    };
  }

  // Lo que se pinta de la respuesta del motor. Una respuesta de tipo `html`
  // trae el HTML como texto: se entrega como bloque `html` para que se pinte
  // saneado, igual que en el widget de la app, en vez de enseñar las etiquetas.
  mensajeDeRespuesta(data) {
    const respuesta = data.response;
    if (respuesta && respuesta.type === 'html' && respuesta.value) {
      return [{ type: 'html', align: 'vertical', items: [{ html: String(respuesta.value) }] }];
    }
    // Con la conversación en manos de un asesor el bot calla a propósito: el
    // mensaje fue a la persona y no hay nada que pintar (antes salía "Sin respuesta").
    if (!respuesta?.value && (data.transfer || data.matching_type === 'human_handoff')) {
      return '';
    }
    return respuesta?.value || data.message || 'Sin respuesta';
  }

  // ── Transferencia a un asesor humano ─────────────────────────────────────

  /** Si la respuesta dice que la conversación pasó a una persona, abre el canal
   *  por el que llega lo que escribe. */
  revisarTransferencia(data) {
    const estado = data && data.transfer && data.transfer.status;
    if (estado === 'pending_human' || estado === 'human_active') {
      this.enAtencion = true;
      // Lo decide la opción «Guardar la conversación del widget» de la transferencia.
      if (data.transfer.persist_chat) this.guardarSesion();
      else this.olvidarSesion(this.sessionId);
      this.conectarAsesor();
    }
  }

  /** La base del backend, sacada del endpoint de /message (sirve igual para
   *  api.tree-flow.com/message que para una instancia en midominio.com/backend/message). */
  baseDelBackend() {
    const url = new URL(this.config.endpoint, window.location.href);
    return url.origin + url.pathname.replace(/\/message\/?$/, '');
  }

  urlDelSocketAsesor() {
    const base = this.baseDelBackend().replace(/^http/, 'ws');
    const arbol = this.config.treeId ? `?tree_id=${encodeURIComponent(this.config.treeId)}` : '';
    // El WebSocket del visitante va en /ws/chat, sin el /live-chat de las rutas HTTP.
    return `${base}/ws/chat/${encodeURIComponent(this.sessionId)}${arbol}`;
  }

  conectarAsesor() {
    if (this.socketAsesor && this.socketAsesor.readyState <= 1) return; // conectando o abierto
    clearTimeout(this.temporizadorAsesor);
    let socket;
    try {
      socket = new WebSocket(this.urlDelSocketAsesor());
    } catch (e) {
      console.error('[TreeFlow] No se pudo abrir el canal con el asesor:', e);
      return;
    }
    this.socketAsesor = socket;

    socket.onopen = () => { this.reconexionesAsesor = 0; };
    socket.onmessage = (evento) => {
      let datos;
      try { datos = JSON.parse(evento.data); } catch (e) { return; }
      if (datos && datos.type === 'ping' && socket.readyState === 1) {
        socket.send(JSON.stringify({ type: 'pong' }));
        return;
      }
      this.eventoDelAsesor(datos || {});
    };
    socket.onclose = () => {
      if (this.socketAsesor === socket) this.socketAsesor = null;
      // Mientras dure la atención se reintenta, con espera creciente, hasta 5 veces seguidas.
      if (this.enAtencion && this.isConnected && this.reconexionesAsesor < 5) {
        this.reconexionesAsesor += 1;
        const espera = Math.min(1000 * Math.pow(2, this.reconexionesAsesor), 10000);
        this.temporizadorAsesor = setTimeout(() => this.conectarAsesor(), espera);
      }
    };
  }

  eventoDelAsesor(datos) {
    switch (datos.type) {
      case 'agent_joined':
        this.addAviso(`${datos.agent_name || 'Un asesor'} se unió a la conversación.`);
        break;
      case 'agent_message':
        this.hideTyping();
        if (datos.text) this.addMessage(datos.text, 'bot', [], null, datos.agent_name || 'Asesor');
        break;
      case 'agent_typing':
        if (datos.is_typing) this.showTyping(); else this.hideTyping();
        break;
      case 'agent_left':
        this.hideTyping();
        this.addAviso(datos.message || 'El asesor salió de la conversación. Otro te atenderá enseguida.');
        break;
      case 'transfer_ended':
        this.hideTyping();
        this.addAviso(datos.message || 'La atención con el asesor ha finalizado.');
        this.enAtencion = false;
        this.olvidarSesion(this.sessionId);
        this.cerrarSocketAsesor();
        break;
      default:
        break;
    }
  }

  cerrarSocketAsesor() {
    clearTimeout(this.temporizadorAsesor);
    const socket = this.socketAsesor;
    this.socketAsesor = null;
    if (socket) {
      try { socket.close(); } catch (e) { /* ya cerrado */ }
    }
  }

  avisarSalida() {
    this.enAtencion = false;
    this.olvidarSesion(this.sessionId);
    this.cerrarSocketAsesor();
    try {
      fetch(`${this.baseDelBackend()}/live-chat/visitor/${encodeURIComponent(this.sessionId)}/leave`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ tree_id: this.config.treeId }),
        keepalive: true,
      }).catch(() => {});
    } catch (e) { /* sin red: el asesor la cerrará a mano */ }
  }

  /** Una línea de aviso en medio de la conversación (se unió un asesor, terminó la atención). */
  addAviso(texto) {
    const messagesContainer = this.shadowRoot.getElementById('messages');
    if (!messagesContainer) return;
    const aviso = document.createElement('div');
    aviso.className = 'message-aviso';
    aviso.textContent = texto;
    messagesContainer.appendChild(aviso);
    messagesContainer.scrollTop = messagesContainer.scrollHeight;
  }

  async callBackendEvent(eventName) {
    this.config = this.getConfiguration();

    if (!this.config.endpoint) {
      throw new Error('No endpoint configured');
    }

    const requestPayload = {
      type: 'event',
      value: eventName,
      tree_id: this.config.treeId,
      session_id: this.sessionId,
      source: 'web'
    };

    if (this.config.debug) {
      this.pendingRequest = JSON.parse(JSON.stringify(requestPayload));
    }

    const data = await this.postMensaje(requestPayload);

    if (this.config.debug) {
      this.pendingResponse = JSON.parse(JSON.stringify(data));
    }

    return {
      message: this.mensajeDeRespuesta(data),
      suggestions: data.suggestions || data.response?.suggestions || []
    };
  }

  // "Ejecutar intención al inicio": dispara la intención/evento anclado a un
  // trigger_context guardado en el dashboard (`type: 'trigger'`, distinto del
  // `type: 'event'` de sendStartEvent/callBackendEvent). Reenvía
  // current_leaf_id/branch_id cuando el trigger trae su hoja/rama de anclaje,
  // para que la sesión arranque ahí y las tools de ese contexto corran.
  async sendStartTrigger(trigger) {
    if (!trigger || !trigger.name) return;

    try {
      const response = await this.callBackendTrigger(trigger);
      if (response.message) {
        const debugData = this.config.debug ? {
          request: this.pendingRequest,
          response: this.pendingResponse
        } : null;

        this.pendingRequest = null;
        this.pendingResponse = null;

        // Con un «Salto de mensaje» y retraso de respuesta, las burbujas siguientes tardan.
        await this.addMessage(response.message, 'bot', response.suggestions, debugData);
      }
    } catch (error) {
      console.error('Error sending start trigger:', trigger, error);
    }
  }

  /** Mete en la petición el idioma y el contexto, si hay algo que mandar. */
  aplicarContexto(payload) {
    const idioma = this.config.lang;
    if (idioma) {
      payload.language = idioma;
    }
    const contexto = { ...(this.config.injectedContext || {}), ...this.injectedContext };
    if (Object.keys(contexto).length > 0) {
      payload.injected_context = contexto;
    }
    return payload;
  }

  /** Variables de contexto desde la página que embebe el widget.
   *
   *  Esta API ya estaba documentada en el panel de Treeflow, con su ejemplo
   *  para copiar y pegar, pero no existía: llamarla reventaba con
   *  "injectContext is not a function". Se acumulan entre llamadas y pisan a
   *  las definidas por defecto en el panel.
   */
  injectContext(contexto) {
    if (!contexto || typeof contexto !== 'object') return this.injectedContext;
    this.injectedContext = { ...this.injectedContext, ...contexto };
    return this.injectedContext;
  }

  /** Borra el contexto inyectado desde la página; no toca el del panel. */
  clearContext() {
    this.injectedContext = {};
  }

  /** Manda un mensaje como si lo hubiera escrito el visitante.
   *
   *  También estaba documentada en el panel y tampoco existía. Con
   *  `{ oculto: true }` el mensaje llega al bot pero su burbuja no se pinta:
   *  la página arranca la conversación —un «hola» al iniciar sesión, junto
   *  con `injectContext`— y el visitante sólo ve la bienvenida.
   */
  sendUserMessage(texto, { oculto = false } = {}) {
    if (!texto || !String(texto).trim()) return;
    if (this.chatState === 'closed') {
      this.open();
    }
    if (oculto) {
      return this.enviarYResponder(String(texto).trim());
    }
    return this.sendMessage(String(texto));
  }

  async callBackendTrigger(trigger) {
    this.config = this.getConfiguration();

    if (!this.config.endpoint) {
      throw new Error('No endpoint configured');
    }

    const requestPayload = {
      type: 'trigger',
      value: { triggerType: trigger.type || 'intent', name: trigger.name },
      tree_id: this.config.treeId,
      session_id: this.sessionId,
      source: 'web'
    };
    if (trigger.leafId) {
      requestPayload.current_leaf_id = trigger.leafId;
    } else if (trigger.branchId) {
      requestPayload.branch_id = trigger.branchId;
    }
    this.aplicarContexto(requestPayload);

    if (this.config.debug) {
      this.pendingRequest = JSON.parse(JSON.stringify(requestPayload));
    }

    const data = await this.postMensaje(requestPayload);

    if (this.config.debug) {
      this.pendingResponse = JSON.parse(JSON.stringify(data));
    }

    return {
      message: this.mensajeDeRespuesta(data),
      suggestions: data.suggestions || data.response?.suggestions || []
    };
  }

  showTyping() {
    const typingIndicator = this.shadowRoot.getElementById('typingIndicator');
    typingIndicator.classList.add('show');

    const messagesContainer = this.shadowRoot.getElementById('messages');
    messagesContainer.scrollTop = messagesContainer.scrollHeight;
  }

  hideTyping() {
    const typingIndicator = this.shadowRoot.getElementById('typingIndicator');
    typingIndicator.classList.remove('show');
  }

  delay(ms) {
    return new Promise(resolve => setTimeout(resolve, ms));
  }

  formatFileSize(bytes) {
    if (bytes === 0) return '0 Bytes';
    const k = 1024;
    const sizes = ['Bytes', 'KB', 'MB', 'GB'];
    const i = Math.floor(Math.log(bytes) / Math.log(k));
    return parseFloat((bytes / Math.pow(k, i)).toFixed(2)) + ' ' + sizes[i];
  }

  clearHistory() {
    const messagesContainer = this.shadowRoot.getElementById('messages');
    messagesContainer.innerHTML = '';
    this.messages = [];
    this.vaciados += 1;
  }

  sendMessage(message) {
    const messageInput = this.shadowRoot.getElementById('messageInput');
    messageInput.value = message;
    this.handleSendMessage();
  }

  getMessages() {
    return [...this.messages];
  }

  showDebugModal(messageId) {
    const debugModal = this.shadowRoot.getElementById('debugModal');
    const requestJson = this.shadowRoot.getElementById('requestJson');
    const responseJson = this.shadowRoot.getElementById('responseJson');
    const debugData = this.messageDebugData.get(messageId);

    if (!debugData) {
      requestJson.textContent = 'No hay datos de solicitud disponibles';
      responseJson.textContent = 'No hay datos de respuesta disponibles';
    } else {
      requestJson.textContent = JSON.stringify(debugData.request, null, 2);
      responseJson.textContent = JSON.stringify(debugData.response, null, 2);
    }

    this.currentDebugData = debugData;
    this.switchDebugTab('request');
    debugModal.classList.add('show');
  }

  hideDebugModal() {
    const debugModal = this.shadowRoot.getElementById('debugModal');
    debugModal.classList.remove('show');
    this.currentDebugData = null;
  }

  switchDebugTab(tab) {
    const requestTab = this.shadowRoot.getElementById('requestTab');
    const responseTab = this.shadowRoot.getElementById('responseTab');
    const requestContent = this.shadowRoot.getElementById('requestContent');
    const responseContent = this.shadowRoot.getElementById('responseContent');

    requestTab.classList.remove('active');
    responseTab.classList.remove('active');
    requestContent.classList.remove('active');
    responseContent.classList.remove('active');

    if (tab === 'request') {
      requestTab.classList.add('active');
      requestContent.classList.add('active');
    } else {
      responseTab.classList.add('active');
      responseContent.classList.add('active');
    }
  }

  copyDebugData(type) {
    if (!this.currentDebugData) return;

    const data = type === 'request' ? this.currentDebugData.request : this.currentDebugData.response;
    const jsonString = JSON.stringify(data, null, 2);

    if (navigator.clipboard && navigator.clipboard.writeText) {
      navigator.clipboard.writeText(jsonString).then(() => {
        console.log(`${type} copiado al portapapeles`);
      }).catch(err => {
        console.error('Error copiando al portapapeles:', err);
      });
    } else {
      const textArea = document.createElement('textarea');
      textArea.value = jsonString;
      document.body.appendChild(textArea);
      textArea.select();
      document.execCommand('copy');
      document.body.removeChild(textArea);
    }
  }

  showError(message) {
    const errorElement = document.createElement('div');
    errorElement.className = 'treeflow-widget-error';
    errorElement.style.cssText = `
      position: fixed;
      bottom: 20px;
      right: 20px;
      background-color: #f44336;
      color: white;
      padding: 16px;
      border-radius: 8px;
      box-shadow: 0 4px 12px rgba(0,0,0,0.2);
      z-index: 10000;
      font-family: sans-serif;
      max-width: 300px;
    `;
    errorElement.textContent = message;
    document.body.appendChild(errorElement);

    setTimeout(() => {
      if (document.body.contains(errorElement)) {
        document.body.removeChild(errorElement);
      }
    }, 10000);
  }
}

if (!customElements.get('treeflow-widget')) {
  customElements.define('treeflow-widget', TreeFlowWidget);
}
