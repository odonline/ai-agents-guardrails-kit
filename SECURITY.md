# Seguridad

## Qué es

Un gate de políticas que se ejecuta en los hooks del agente. Reduce errores y deja auditoría. **No es un sandbox.**

## Límites conocidos

- No interpreta el shell: variables, `eval`, base64 e intérpretes (`python3 -c`, `node -e`) lo esquivan.
- `env`, `printenv` y búsquedas recursivas (`grep -r`) pueden exponer secretos.
- `ask` lo resuelve el harness; en modos que auto-aprueban puede no haber pregunta.
- Antigravity ignora los fallos de hooks de workspace (falla abierto).
- El completion gate bloquea un intento; en el segundo libera al agente. La autoridad es la CI.

La contención recomendada está en [`Docs/containment.md`](./Docs/containment.md).

## Reportar una vulnerabilidad

Usar el reporte privado de GitHub ("Security" → "Report a vulnerability"). Hay que habilitarlo en la configuración del repositorio.
