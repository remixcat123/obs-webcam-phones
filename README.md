# Webcam P2P Persistente para OBS Studio (v3.0)
 
Aplicación web estática (pensada para desplegarse en **GitHub Pages** bajo HTTPS) que convierte un teléfono móvil o una cámara web de la PC en una fuente de video de baja latencia para **OBS Studio** (mediante *Fuente de Navegador*), usando **WebRTC P2P sobre PeerJS**. Incluye ajustes manuales del sensor, perfiles, y un **control remoto** para cambiar enfoque, ISO o exposición cuando el equipo está fijo en un soporte lejos de ti.
 
No necesita servidor propio, instalación ni paso de compilación: son archivos estáticos con módulos ES.
 
## Las tres páginas
 
| Página | URL | Para qué sirve |
|---|---|---|
| **Emisor** | `https://remixcat123.github.io/obs-webcam-phones/` | Se abre en el teléfono o la PC con la cámara. Aquí se configura todo. |
| **Receptor** | `.../?view&id=SALA&password=CLAVE` | Se pega en OBS como *Fuente de Navegador*. Fondo transparente. |
| **Control remoto** | `.../remotecontrol.html?id=SALA&password=CLAVE` | Se abre en cualquier navegador para ajustar la cámara a distancia. |
 
El emisor genera las dos URLs con los botones **Copiar URL para OBS** y **Copiar URL del control remoto**.
 
## Características
 
### Emisor (teléfono o PC)
- **Cámara:** selector de lente; en móviles prioriza la trasera de menor índice y recuerda tu elección.
- **Formato:** resoluciones de 480p a 2160p en 16:9 y 9:16, FPS (`24`, `30`, `60`) y bitrate máximo (2000–8000 kbps). Las opciones se **filtran según lo que declara la cámara** (por ejemplo, desaparece 60 fps si el sensor llega a 30) y, si lo guardado ya no es válido, se ajusta al valor más cercano y te avisa.
- **Códec:** `Auto`, `H.264` o `VP8`. H.264 se fuerza recortando la oferta SDP del receptor, de modo que el teléfono use su codificador por hardware si lo tiene. El monitor muestra el códec y el codificador reales.
- **Controles del sensor, dinámicos:** se dibujan a partir de `getCapabilities()`, así que cada teléfono muestra solo lo que su cámara permite (ISO, tiempo de exposición, enfoque, temperatura de color, zoom, compensación EV, linterna...).
  - Tiempo de exposición con **slider logarítmico** y etiqueta legible (`1/60 s`).
  - Al pasar un ajuste a manual arranca en un valor razonable (1/60 s, 5000 K, 1 m), no en el mínimo.
  - La temperatura muestra el **valor realmente aplicado** cuando el sensor lo ajusta a uno cercano.
  - **Restauración verificada:** al abrir la cámara se reaplican los ajustes guardados, se comprueba lo que el sensor informa y se reintenta solo lo que falte; si no se logra, te avisa.
  - Las capacidades se vuelven a leer poco después de abrir la cámara, por si Chrome las completa tarde.
- **Persistencia (`localStorage`):** clave, ID de sala, cámara, resolución, FPS, bitrate, códec, ajustes del sensor **por cámara**, modo ahorro y estado del control remoto. Al reabrir, todo vuelve como estaba.
- **Perfiles:** guardan formato, bitrate, códec, cámara (por identificador y por nombre) y los valores manuales del sensor. Se pueden exportar e importar en `.json` (con validación). Al aplicar un perfil en otro teléfono, la cámara se busca por identificador y luego por nombre; los perfiles antiguos siguen funcionando.
- **Ahorro de recursos:** *Modo ahorro* (desconecta el preview y bloquea el monitor), *Modo OLED* (pantalla negra con doble toque) y `WakeLock`. La transmisión no se interrumpe.
- **Monitor de métricas WebRTC** (bajo demanda): resolución efectiva, FPS reales con el motivo de limitación (`cpu` / `bandwidth`), bitrate, latencia (RTT) y códec/codificador.
- **Botón Diagnóstico:** vuelca capacidades, estado, códecs negociados y un registro de eventos. Es la mejor forma de reportar un problema.
 
### Receptor (OBS)
- **Fondo 100 % transparente**, también en las franjas laterales cuando la proporción no coincide con la de la escena.
- Al perder la conexión **suelta el video** (no deja el último cuadro ni un rectángulo negro) y **reconecta solo**.
- Pide la clave en pantalla solo si hace falta.
 
### Control remoto
Ajusta la cámara del teléfono desde otro navegador, **sin recibir video** (no duplica la codificación ni el calor). Para verificar el resultado usas la fuente de OBS, que ya muestra la imagen.
 
**Cómo usarlo**
1. En el teléfono escribe una **clave** y marca **Permitir control remoto** (apagado por defecto; se conserva entre recargas).
2. Pulsa **Copiar URL del control remoto** y ábrela en el otro equipo.
3. Verás los mismos ajustes que en el teléfono, más el bitrate, la latencia medida y un botón *Resincronizar*. Los cambios se reflejan en ambos lados; si tocas los dos a la vez, gana el último.
 
**Seguridad**
- **Exige clave:** sin clave en el teléfono, nadie puede conectarse aunque el interruptor esté activado. Si la borras, se apaga solo. Cambiar la clave desconecta a todos.
- **Lista fija de ajustes:** solo se aceptan claves que la cámara declara, con el tipo correcto (modos de su lista, números, interruptores). **Nunca** cámara, resolución, FPS ni códec, porque cortarían la transmisión.
- Hasta **3 controles** a la vez, límite de 40 mensajes por segundo y mensajes de hasta 2 KB hacia el teléfono.
- Al control no se le envían identificadores del dispositivo.
- Reconexión automática si el teléfono recarga la página.
 
## Estructura del proyecto
 
| Archivo | Contenido |
|---|---|
| `index.html`, `styles.css` | Interfaz del emisor y del receptor; estilos compartidos. |
| `main.js` | Lógica del emisor y del receptor; integra el control remoto. |
| `camera.js` | Apertura de cámara, motor de sensores (un solo bloque `advanced`), cola, restauración verificada. |
| `webrtc.js` | PeerJS: emisor, receptor con auto-reparación, recorte SDP, métricas y concentrador de conexiones de control. |
| `config.js` | Rutas, presets, filtro por capacidades, normalizador de perfiles, sesión, URLs. |
| `sensorui.js` | Dibujado de los controles del sensor; lo comparten el emisor y el control remoto. |
| `remote.js` | Protocolo del control remoto: acceso, filtrado, límites, mensajes. Sin DOM ni PeerJS. |
| `remotecontrol.html`, `remotecontrol.js` | Página del control remoto. |
 
Dependencia externa: [PeerJS 1.5.4](https://peerjs.com/) cargado desde `unpkg.com` (versión fijada). No hay `npm`.
 
## Despliegue y desarrollo
 
- **GitHub Pages:** sube todos los archivos a la rama publicada y activa Pages. Tarda uno o dos minutos; si no ves los cambios, recarga sin caché (en OBS: *Actualizar caché de la página actual*).
- **HTTPS obligatorio:** el navegador solo da acceso a la cámara en contexto seguro (`https://` o `localhost`). Desde el teléfono por IP local necesitas HTTPS, por eso se publica en GitHub Pages.
- **Local:** con *Live Server* de VS Code funciona en `localhost` de la propia PC.
- El video es **solo imagen, sin audio**.
 
## Compatibilidad y estado real
 
Probado por el autor en navegador móvil (Chrome, Brave), Opera GX en PC y OBS:
 
| Equipo | Códec y codificador observados |
|---|---|
| Redmi 11 Pro | VP8 por software (`libvpx`) → **H.264 por hardware** (MediaTek) |
| Galaxy S20 FE | VP8 por hardware (Qualcomm) |
| Galaxy A10s | **H.264 por hardware** (MediaTek) |
 
No probado: Galaxy S7 Edge, iOS/Safari.
 
**Limitaciones conocidas** (dependen del teléfono y del navegador, no solo del código):
- **Android:** Chrome exige Android 10 o superior desde su versión 139; teléfonos más antiguos se quedan en versiones anteriores.
- **Los controles manuales dependen del driver de cámara.** Los rangos varían mucho: por ejemplo, el enfoque del S20 FE solo llega a 0,22 m, mientras que el del Redmi llega a 10 m.
- **Temperatura de color:** Chrome la acerca a valores preestablecidos del sensor; por eso puede aplicarse un valor distinto al pedido (la interfaz muestra el aplicado).
- **FPS:** con poca luz, la exposición automática puede alargar el tiempo de exposición y bajar los FPS reales; la exposición manual (≈ 1/60 s) con más ISO suele evitarlo.
- **Red:** solo se usa STUN (sin TURN). Entre redes distintas, o con datos móviles tras CGNAT, la conexión directa puede no establecerse.
- **Receptor:** si el emisor cierra la llamada antes de enviar video (clave equivocada o cámara aún no lista), aparece la ventana de contraseña, que oscurece la escena en OBS.
- Si el teléfono recarga la página, PeerJS puede tardar unos segundos en liberar el ID de sala; esto no está probado a fondo.
 
## Solución de problemas
 
| Síntoma | Qué probar |
|---|---|
| Fondo oscuro en OBS sin cámara | Actualiza la caché de la fuente de navegador tras subir los cambios. Si ves una tarjeta «Contraseña de Sala», es la ventana de clave. |
| FPS bajos con `(cpu)` | Baja la resolución o cambia a **H.264**. |
| FPS bajos sin etiqueta | Revisa la luz; prueba exposición manual. |
| El control remoto no conecta | Comprueba que el interruptor esté activado, que haya clave y que sea la misma, y que el emisor esté abierto. El control muestra el motivo. |
| Un ajuste no se aplica | El teléfono lo rechazó: la interfaz lo indica. Pulsa **Diagnóstico** para ver capacidades y estado. |
 
## Privacidad y seguridad
 
- El video viaja **punto a punto**; el servidor de PeerJS solo coordina la conexión y no lo almacena ni retransmite.
- Usa un **ID de sala aleatorio** y **clave** siempre que transmitas fuera de tu red local.
- ⚠️ **La clave va en la URL** (receptor y control remoto) y en los metadatos de señalización, y el código es público. Es un filtro de acceso, **no seguridad fuerte**: quien tenga el enlace puede ver el video o, con el control remoto activo, cambiar la cámara. No muestres esas URL en pantalla durante un directo y cámbiala si se filtra.
- El texto de **Diagnóstico** incluye modelo de cámara e identificadores del dispositivo, pero no la clave; revísalo antes de publicarlo.
 
## Historial de versiones
 
### v3.0
- **Nuevo: control remoto** (`remotecontrol.html`) con clave obligatoria, lista fija de ajustes y reconexión automática.
- **Sensores:** motor de un solo bloque `advanced`, valores iniciales razonables al pasar a manual, restauración verificada con reintentos, refresco de capacidades, temperatura aplicada visible y valores sin ruido decimal.
- **Rendimiento:** selector de códec con H.264 forzado por recorte SDP, indicador de códec y codificador, motivo de limitación en el monitor, *Modo ahorro*.
- **Opciones según la cámara** y corrección de lo guardado; perfiles con códec y cámara.
- **Receptor:** fondo transparente y limpieza del video al perder la conexión.
- **Estructura:** `sensorui.js` y `remote.js` separados.
 
### v2.1
Versión base: doble modo emisor/receptor, perfiles, monitor, Modo OLED.
 
## Créditos y notas de campo
 
- **Arquitectura y visión:** definidas por mi, decidiendo qué debía hacer cada pieza y probó cada cambio en teléfonos reales.
- **De Gemini a Claude:** la primera versión del proyecto la levantó **Gemini (IA)**. Cuando empezó a entrar en bucles con soluciones redundantes y no podía seguir el ritmo, el proyecto se migró a **Claude (IA)**.
- **Fase mixta:** durante un tiempo Claude revisaba y daba observaciones, y Gemini aplicaba las correcciones.
- **El relevo final:** cuando Gemini se quedó corto, **Claude tomó el control del código** y lo llevó al entregable actual, verificando con simulaciones y navegadores de prueba antes de cada entrega. Las pruebas en hardware real las hizo el autor.
- **Estado actual («funciona, pero...»):** es un proyecto que toca WebRTC, redes locales y drivers de cámara distintos según el teléfono, así que **tiene algunos fallos mínimos y comportamientos rebeldes bajo el capó**... aunque, si no los buscas, **creo que casi ni se notan**.
 
## Contribuir
 
Las *issues* y los *PR* son bienvenidos. Para reportar un problema, indica el modelo del teléfono, el navegador y adjunta la salida del botón **Diagnóstico**.
 

