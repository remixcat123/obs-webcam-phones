# Webcam P2P Persistente para OBS Studio (v2.1)

Aplicación web estática (pensada para desplegarse en **GitHub Pages** bajo HTTPS) que permite utilizar un teléfono móvil o una cámara web conectada a la PC como fuente de video de baja latencia en **OBS Studio** (mediante *Fuente de Navegador*) usando **WebRTC P2P sobre PeerJS** dentro de la red local (LAN).

## Características principales
- **Doble modo desde una misma URL:** Modo emisor por defecto (`?id=SALA`) y modo receptor transparente con reconexión automática (`?view&id=SALA`) y contraseña opcional.
- **Captura y formato:** Selección de lente/cámara (priorizando cámara trasera en móviles), presets de resolución en 16:9 y 9:16, FPS (`24`, `30`, `60`) y control de bitrate WebRTC (`maxBitrate` y `maintain-resolution`), con cambio de pista en caliente (`replaceTrack`).
- **Controles dinámicos del sensor:** Lectura de capacidades reales del dispositivo (`getCapabilities()` / `getSettings()`) con controles sincronizados, manejo de modos automáticos/manuales y reaplicación segura.
- **Perfiles persistentes y JSON:** Guardado de perfiles con persistencia en `localStorage` y exportación/importación manual en formato `.json` con ajuste de rangos (`clamping`) al sensor activo.
- **Ahorro energético y métricas:** Bloqueo de pantalla (`WakeLock`), modo ahorro OLED a doble toque ocultando el preview local y monitor de métricas WebRTC bajo demanda.

## Conectividad y privacidad (LAN e Internet)
- **Flujo P2P directo:** El video viaja punto a punto (WebRTC) entre tu dispositivo y OBS Studio o Navegador; el servidor de señalización (PeerJS) solo coordina el enlace inicial y no almacena ni retransmite tu video.
- **Uso en red local o remota:** Aunque está optimizado para baja latencia en red local (LAN), también puede conectar entre distintas redes cuando el NAT/firewall lo permite (mediante STUN).
- **Buenas prácticas de acceso:** Utiliza un **ID de sala aleatorio** y configura siempre una **clave opcional** si vas a usar la transmisión fuera de tu red local. Evita mostrar la URL del receptor (`?view&id=...`) en pantalla durante una transmisión en vivo.

## Créditos, notas de campo y estado real
- **Arquitectura y visión:** Definidas por el autor, con asistencia iterativa de **Gemini (IA)** en el diseño de contratos, depuración paso a paso y ajuste de la arquitectura modular.
- **El relevo técnico (Gemini + Claude):** Como **Gemini** entró en bucle con soluciones redundantes, el proyecto se trasladó a **Claude**; combinando las observaciones de este último con las correcciones que Gemini recibía de él —y tras una revisión final de Claude—, se logró levantar este bonito proyecto.
- **Estado actual ("funciona, pero..."):** Como buen proyecto en evolución que toca WebRTC, redes locales y drivers de cámara distintos según el teléfono, **tiene algunos fallos mínimos y comportamientos rebeldes bajo el capó**... aunque, si no los buscas, **creo que casi ni se notan**. Las *issues* y *PRs* para pulir esos detalles son más que bienvenidos.

