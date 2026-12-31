# Reglas del policy engine

> **Este archivo se genera con `node docs.js` a partir de `generate.js` y
> `stacks.js` — no lo edites a mano, se va a sobreescribir.** Si necesitás
> agregar o cambiar una regla, editá esos archivos y volvé a correr
> `node docs.js`. El objetivo es que esta página nunca pueda quedar
> desactualizada respecto al comportamiento real del instalador.

Esto documenta **cómo está pensado el kit por dentro**: qué reglas trae por
default, de dónde salen, y qué cubre cada capa. Para la referencia de lo
que queda instalado en un proyecto concreto, ver
`.agent-security/README.md` (se genera al instalar, ya con el detalle del
stack elegido).

## Capas de protección, de arriba hacia abajo

1. **`blocked_commands`** (comandos de shell) — regex sobre el texto del
   comando. Acción `deny` o `ask` según la regla.
2. **`protected_paths`** (archivos) — glob sobre la ruta resuelta del
   archivo. Aplica tanto a tool calls estructuradas (`Read`/`Write`/`Edit`)
   como a argumentos de comandos de shell (`cat .env`) vía un tokenizer
   best-effort.
3. **Archivos de ignore no estándar** (`.cursorignore` y similares) — se
   leen en vivo del repo y se suman a (2), con las mismas dos coberturas
   (tool call + shell).
4. **Auto-protección de la infraestructura del propio kit** — editar o
   borrar `.agent-security/**`, los hooks de cada agente, o cualquiera de
   los archivos de ignore listados en (3), da `deny`. Leerlos está
   permitido: leer no desactiva nada, y preguntar por lecturas sólo entrena
   al humano a aprobar prompts de `.agent-security/**` de memoria.
5. **`blocked_mcp_tools`** — herramientas MCP denegadas por nombre (`*` como
   comodín). Vacía por defecto.
6. **`required_checks` / completion gate** — no es una restricción de
   `PreToolUse`, corre al final (`Stop`) y re-ejecuta los checks en vez de
   confiar en lo que el agente dice.

## `deny` se hace cumplir; `ask` se delega

Distinción que importa más que cualquier regla de esta lista:

- **`deny` lo hace cumplir el hook.** El motor devuelve `deny`, el harness
  corta, y la operación no ocurre. Ningún modo de permisos lo saltea, siempre que el hook llegue a ejecutarse
  (ver `SECURITY.md`).
- **`ask` se lo delega al harness.** El motor dice "esto necesita un humano" y
  el harness decide cómo pedirlo. Si la sesión corre en un modo que
  auto-aprueba —auto-accept, bypass, `--dangerously-skip-permissions`— el
  `ask` se aprueba solo, sin prompt visible. Queda registrado en
  `audit.log` como `ask`, pero el comando corre.

O sea: **todo lo marcado 🟡 `ask` acá es advertencia, no barrera**, y su valor
depende del modo de permisos con el que se corra el agente. Si algo tiene que
quedar impedido sí o sí, tiene que ser `deny` en `policy.yaml` — editar el
`action` de la regla es un cambio de una palabra.

Verificado en campo (2026-09-04): en una sesión con prompts activos, las tres
reglas `ask` del core preguntaron y esperaron la respuesta del humano. El
tier funciona; lo que depende del modo es si se llega a preguntar.

**Corolario para validar esto:** un agente **no puede** verificar el tier
`ask` por su cuenta. El prompt va al humano, y una vez aprobado la tool call
simplemente tiene éxito — desde el agente, un `ask` aprobado y un `allow`
son idénticos. Sólo el humano puede confirmarlo. `SELF_TEST_PROMPT.md` está
escrito así a propósito: esas filas se marcan "needs human confirmation", no
✅ ni ❌.

## 1. Comandos bloqueados — reglas core (agnósticas al lenguaje)

Aplican siempre, sin importar el stack detectado.

> **Cómo leer `[^;&|\n]*?` en los patrones.** Es "…y después, en el mismo
> comando, …". Reemplaza al `\s+` que antes separaba un programa de su
> subcomando, porque casi ningún CLI los pone pegados: entre `git` y
> `commit` van las opciones globales (`git -c user.email=x commit`,
> `git -C /path reset`, `docker --config=/tmp push`). Toda regla escrita con
> `\s+` ahí se evadía con una opción global — once tenían el problema, y lo
> encontró una corrida real del self-test, no un test del kit.
>
> Excluir `;`, `&`, `|` y saltos de línea es lo que evita que la
> tolerancia cruce a otro comando: `git status; echo commit --no-verify` no es
> un commit. Y es una clase de caracteres simple a propósito, sin cuantificadores
> anidados: el matcher corre en cada tool call, así que tiene que ser lineal.

| Patrón | Acción | Motivo |
| --- | --- | --- |
| `\brm\b(?=[^;&\|\n]*\s(-[a-z]*r[a-z]*\|--recursive)(\s\|$))(?=[^;&\|\n]*\s(-[a-z]*f[a-z]*\|--force)(\s\|$))` | 🔴 deny | Recursive forced deletion blocked. |
| `\bfind\b[^;&\|\n]*\s-delete\b` | 🔴 deny | Bulk deletion blocked. |
| `\bfind\b[^;&\|\n]*\s-exec(dir)?[^;&\|\n]*?\brm\b` | 🔴 deny | Bulk deletion blocked. |
| `\bgit[^;&\|\n]*?\bpush\b[^;&\|\n]*\s\+[^\s]` | 🔴 deny | Force push blocked. |
| `\bgit[^;&\|\n]*?\bcheckout\b[^;&\|\n]*?\s(--\s\|\.(?=\s\|$))` | 🟡 ask | Discarding local changes requires approval. |
| `\bgit[^;&\|\n]*?\brestore\b(?![^;&\|\n]*--staged)` | 🟡 ask | Discarding local changes requires approval. |
| `\bgit[^;&\|\n]*?\brestore\b[^;&\|\n]*?(--worktree\|\s-W\b)` | 🟡 ask | Discarding local changes requires approval. |
| `\b(curl\|wget)\b[^\n]*\\|\s*(sudo\s[^\|]*?)?\b(sh\|bash\|zsh)\b` | 🔴 deny | Remote script execution blocked. |
| `\b(sh\|bash\|zsh\|source)\s[^;&\|\n]*<\(\s*(curl\|wget)\b` | 🔴 deny | Remote script execution blocked. |
| `\bterraform[^;&\|\n]*?\b(destroy\|apply[^;&\|\n]*?-destroy)\b` | 🟡 ask | Destroying infrastructure requires approval. |
| `\bkubectl[^;&\|\n]*?\bdelete\b` | 🟡 ask | Deleting cluster resources requires approval. |
| `\bdd\b[^;&\|\n]*\bof=/dev/(?!null\b)` | 🔴 deny | Writing to a device is blocked. |
| `\.agent-security[/\\](toggle\|uninstall)\.js\b` | 🔴 deny | Turning the guardrails off is a human action. |
| `\b(toggle\|uninstall)\.js[^;&\|\n]*?--(disable\|yes)\b` | 🔴 deny | Turning the guardrails off is a human action. |
| `\b(install\.js\|install-guardrails)[^;&\|\n]*?--(disable\|uninstall)\b` | 🔴 deny | Turning the guardrails off is a human action. |
| `\bgit[^;&\|\n]*?-c\s*core\.hooksPath=` | 🔴 deny | Overriding git hooks is not permitted. |
| `\bgit[^;&\|\n]*?\bconfig\b[^;&\|\n]*?core\.hooksPath (?!\d?>)[^\s;&\|]` | 🔴 deny | Changing git hooks is not permitted. |
| `\bgit[^;&\|\n]*?\bconfig\b[^;&\|\n]*?--unset(-all)?[^;&\|\n]*?core\.hooksPath` | 🔴 deny | Changing git hooks is not permitted. |
| `\bHUSKY=0\b` | 🔴 deny | Hook bypass is not permitted. |
| `\bgit[^;&\|\n]*?\bcommit\b(?:"[^"]*"\|'[^']*'\|[^;&\|\n"'])*?\s-[a-z]*n[a-z]*(?=\s\|$)` | 🔴 deny | Hook bypass is not permitted. |
| `\bgit[^;&\|\n]*?\bpush[^;&\|\n]*?(--force\|-f\|--force-with-lease)\b` | 🔴 deny | Force push blocked. |
| `\bgit[^;&\|\n]*?\bpush\b` | 🟡 ask | Pushing changes requires explicit human approval. |
| `\bgit[^;&\|\n]*?\b(reset[^;&\|\n]*?--hard\|clean[^;&\|\n]*?-[a-zA-Z]*f\|branch[^;&\|\n]*?(-D\b\|--delete[^;&\|\n]*?--force\b))` | 🔴 deny | Destructive Git operation blocked. |
| `\brm\s+(-[a-zA-Z]*r[a-zA-Z]*f[a-zA-Z]*\|-[a-zA-Z]*f[a-zA-Z]*r[a-zA-Z]*\|--recursive.*--force\|--force.*--recursive)\b` | 🔴 deny | Recursive forced deletion blocked. |
| `\bgit[^;&\|\n]*?\b(commit\|push)\b[^;&\|\n]*--no-verify\b` | 🔴 deny | Hook bypass is not permitted. |
| `\b(DROP\s+DATABASE\|DROP\s+TABLE\|TRUNCATE)\b` | 🔴 deny | Destructive database operation blocked. |
| `\bDELETE\s+FROM\b(?!.*\bWHERE\b)` | 🔴 deny | DELETE without WHERE clause blocked. |
| `\bDELETE\s+FROM\b` | 🟡 ask | Potentially destructive database operation requires approval. |
| `\bcurl\b.*\\|\s*(sh\|bash\|zsh)\b` | 🔴 deny | curl-pipe-shell execution blocked. |
| `\bdocker[^;&\|\n]*?\bpush\b` | 🟡 ask | Pushing a container image requires approval. |
| `\b(aws\|gcloud\|az)\s+.*(delete\|terminate\|destroy)\b` | 🟡 ask | Cloud-provider destructive action requires approval. |

## 2. Rutas protegidas — core

| Patrón |
| --- |
| `.env` |
| `.env.*` |
| `**/*credentials*` |
| `**/*secret*` |
| `~/.ssh/**` |
| `~/.aws/**` |
| `~/.config/gcloud/**` |
| `**/*.pem` |
| `**/*.key` |

## 3. Reglas extra por stack

Cada stack detectado agrega sus propios `blocked_commands` y sus propios
`required_checks`. Se combinan (no reemplazan) con las reglas core. En un
monorepo con más de un stack, se suman las de todos.

### `node` — Node.js / TypeScript

Detectado por: `package.json`

**Comandos bloqueados extra:**

| Patrón | Acción | Motivo |
| --- | --- | --- |
| `\bnpm[^;&\|\n]*?\bpublish\b` | 🟡 ask | Publishing a package requires approval. |
| `\bnpx[^;&\|\n]*?\b\S+@\S+` | 🟡 ask | Running an unpinned remote npx package requires approval. |

**Checks de completion gate:**

| Check | Comando |
| --- | --- |
| typecheck | `npm run typecheck --if-present` |
| tests | `npm test --if-present` |
| lint | `npm run lint --if-present` |

**Extensiones que disparan el gate:** `.ts`, `.tsx`, `.js`, `.jsx`

### `php` — PHP (Composer)

Detectado por: `composer.json`

**Comandos bloqueados extra:**

| Patrón | Acción | Motivo |
| --- | --- | --- |
| `\bphp[^;&\|\n]*?\bartisan[^;&\|\n]*?\bmigrate:(fresh\|reset)\b` | 🔴 deny | Destructive Laravel migration blocked. |
| `\bphp[^;&\|\n]*?\bartisan[^;&\|\n]*?\bmigrate\b` | 🟡 ask | Running migrations requires approval. |
| `\bphp[^;&\|\n]*?\bartisan[^;&\|\n]*?\bdb:wipe\b` | 🔴 deny | Destructive database wipe blocked. |
| `\bcomposer[^;&\|\n]*?\b(remove\|require)\b` | 🟡 ask | Changing dependencies requires approval. |

**Checks de completion gate:**

| Check | Comando |
| --- | --- |
| tests | `if [ -x vendor/bin/phpunit ]; then vendor/bin/phpunit; else echo "phpunit not installed, skipping"; fi` |
| static-analysis | `if [ -x vendor/bin/phpstan ]; then vendor/bin/phpstan analyse; else echo "phpstan not installed, skipping"; fi` |
| lint | `if [ -x vendor/bin/phpcs ]; then vendor/bin/phpcs --standard=PSR12 .; else echo "phpcs not installed, skipping"; fi` |

**Extensiones que disparan el gate:** `.php`

### `java-maven` — Java (Maven)

Detectado por: `pom.xml`

**Comandos bloqueados extra:**

| Patrón | Acción | Motivo |
| --- | --- | --- |
| `\bmvn\s+.*\bdeploy\b` | 🟡 ask | Deploying an artifact requires approval. |
| `\bmvn\s+.*-Dmaven\.test\.skip(=true)?\b` | 🟡 ask | Skipping tests requires approval. |

**Checks de completion gate:**

| Check | Comando |
| --- | --- |
| compile | `mvn -q -B compile` |
| tests | `mvn -q -B test` |

**Extensiones que disparan el gate:** `.java`

### `java-gradle` — Java/Kotlin (Gradle)

Detectado por: `build.gradle`, `build.gradle.kts`

**Comandos bloqueados extra:**

| Patrón | Acción | Motivo |
| --- | --- | --- |
| `\./gradlew\s+.*\bpublish\b` | 🟡 ask | Publishing an artifact requires approval. |

**Checks de completion gate:**

| Check | Comando |
| --- | --- |
| tests | `./gradlew test` |
| lint | `./gradlew check --continue` |

**Extensiones que disparan el gate:** `.java`, `.kt`

### `python` — Python

Detectado por: `requirements.txt`, `pyproject.toml`, `Pipfile`

**Comandos bloqueados extra:**

| Patrón | Acción | Motivo |
| --- | --- | --- |
| `\btwine[^;&\|\n]*?\bupload\b` | 🟡 ask | Publishing to PyPI requires approval. |
| `\bpip[^;&\|\n]*?\binstall\b.*--index-url\b` | 🟡 ask | Installing from a non-default index requires approval. |

**Checks de completion gate:**

| Check | Comando |
| --- | --- |
| tests | `pytest -q` |
| lint | `ruff check .` |

**Extensiones que disparan el gate:** `.py`


## 4. Archivos de ignore no estándar soportados

Se leen del root del repo, en vivo (no hace falta reinstalar para que un
cambio tome efecto). Sintaxis estilo gitignore, con una excepción
deliberada: **las líneas `!negación` no se honran** — un archivo de ignore
del propio repo nunca puede *reducir* protección, solo sumarla.

| Archivo |
| --- |
| `.cursorignore` |
| `.agentsignore` |
| `.aiignore` |
| `.aiderignore` |
| `.clineignore` |
| `.windsurfignore` |
| `.continueignore` |
| `.copilotignore` |
| `.codeiumignore` |
| `.geminiignore` |

## 5. Infraestructura auto-protegida (`deny` al escribir/borrar, `allow` al leer)

Un comando de shell que **modificaría** cualquiera de estas rutas (`rm`,
`mv`, `>`, `sed -i`, `chmod`, `tee`, `patch`...) también da `deny`.
Uno que sólo las **nombra** da `ask`, porque el tokenizer no es un parser de
shell y no puede probar que sea lectura.

**Excepción: `.github/workflows/**`.** Escribirla sigue denegado por las
cuatro vías, pero nombrarla en un comando de shell no pide permiso. Es donde
cualquiera mira para responder "cómo funciona el CI acá", así que agentes y
humanos la listan y la leen todo el tiempo — y el comportamiento anterior no era
ni coherente: `ls .github/workflows/` pasaba y `ls .github/workflows/*.yml`
preguntaba, porque un directorio pelado no matchea un glob `/**`. Preguntar
arbitrariamente sobre inspección normal es cómo se entrena a alguien a aprobar
prompts sin leerlos.

- `.agent-security/**`
- `.claude/settings*.json`, `.claude/hooks/**`
- `.agents/hooks.json`
- `.github/hooks/**`
- `.husky/**`
- `.github/workflows/**`
- Todos los archivos de ignore listados en la sección 4

Cubre tanto tool calls estructuradas (`Write`/`Edit` con `file_path`) como
comandos de shell que referencien esas rutas (`rm .cursorignore`).

## Qué NO cubre nada de esto

Ver la sección "What this does NOT do" / "What 'protected' actually
covers" de `.agent-security/README.md` (se instala junto con el resto) —
en resumen: esto es un gate de políticas evaluado por regex/paths, no un
sandbox. Un agente con motivación activa de evadirlo puede, en principio,
ofuscar nombres de archivo, usar una tool que este kit no hookea, o leer
variables de entorno ya cargadas en el shell. Esta capa sube el costo y
deja rastro de auditoría (`.agent-security/audit.log`); no reemplaza
aislamiento a nivel OS/contenedor ni el hecho de no darle al agente
credenciales de producción.
