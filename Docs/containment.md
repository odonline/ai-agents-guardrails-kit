# Contención de referencia

El motor de políticas es un gate, no un sandbox: un intérprete (`python3 -c`, `node -e`), una variable o un pipe codificado lo esquivan. La frontera de seguridad tiene que estar en el sistema operativo y en el repositorio remoto.

## Capas, de la más fuerte a la más débil

1. Sin credenciales de producción al alcance del agente.
2. Contenedor o VM que solo ve el proyecto.
3. Branch protection con CI obligatoria y revisión humana.
4. Sandbox nativo del harness (capa adicional; el de Bash de Claude Code no es una frontera de seguridad).
5. Hooks de este kit (guía y auditoría).

## Ejecutar checks sin red

Sirve para tests y lint, no para correr el agente (necesita llegar a su API).

```bash
docker run --rm --network none --read-only --tmpfs /tmp:exec \
  --cap-drop ALL --security-opt no-new-privileges \
  --user "$(id -u):$(id -g)" -e HOME=/tmp \
  --mount type=bind,source="$PWD",target=/work -w /work \
  node:22 npm test
```

`--tmpfs /tmp` se monta `noexec` por defecto: los tests que crean hooks de git en `/tmp` fallan porque no pueden ejecutarlos. Por eso `/tmp:exec`.

En Git Bash (Windows), MSYS convierte `/work` en una ruta de Windows y Docker la rechaza. Desactivar la conversión y pasar la ruta del proyecto en formato Windows:

```bash
MSYS_NO_PATHCONV=1 docker run --rm --network none --read-only --tmpfs /tmp:exec \
  --cap-drop ALL --security-opt no-new-privileges \
  --user "$(id -u):$(id -g)" -e HOME=/tmp \
  --mount type=bind,source="$(pwd -W)",target=/work -w /work \
  node:22 npm test
```

## Correr el agente

Necesita un proxy de salida con allowlist (API del proveedor y registros de paquetes). Este kit no lo provee.

## Verificación

- Dentro del entorno, leer `~/.ssh/id_rsa` falla porque el archivo no existe.
- Con `--network none`, `node -e "fetch('https://example.com').catch(()=>process.exit(1))"` sale con 1.
