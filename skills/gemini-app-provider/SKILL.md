---
name: gemini-app-provider
description: "Как эффективно использовать провайдер Gemini App (gemini-app) в тредах BB, AI Factory / AIF Helper и Контент-Заводе: сплит лимитов с Antigravity, запуск дочерних субтредов BB, код-ревью и выбор моделей. Use when: gemini-app, GeminiAppBridge, настройка сценария контент-завода или aif-helper на Gemini App, экономия лимита Antigravity."
---

# Провайдер Gemini App (`gemini-app`) в BB, AI Factory и Контент-Заводе

> Провайдер работает **только на macOS** (`Work Server (MAC Mini)`, `host_7sea4qaad8`) через `/Applications/Gemini.app` (обычный режим «Спроси» — **отдельный лимит от Antigravity**) и `/Applications/GeminiAppBridge.app`.

## 1. Сплит лимитов: Gemini App + Antigravity (`agy`) / Codex / Claude Code

В `v0.3.0` провайдер `gemini-app` работает нативно в сессии BB — получает `<system_instructions>` BB, каталог скиллов, авто-снимок проекта/git и полный **BB Bridge**:
- **Файлы и скиллы:** `list_dir`, `read_file`, `read_skill` (включая `ORIGINAL.md`, `references/*.md`), `write_files` (lossless Markdown).
- **Код и ревью:** `git_diff` (`git status` + `git diff`), `run_command` (в `cwd` с `$BB_PROJECT_ID`, `$BB_THREAD_ID`, `$BB_ENVIRONMENT_ID`, `$BB_SERVER_URL`).
- **Субтреды BB (нативные дочерние треды `--parent-thread`):** `bb_spawn_agent`, `bb_wait_thread`, `bb_tell_thread`, `bb_list_threads`, `bb_thread_output`. На время `bb_wait_thread` / `run_command` блокировка окна `Gemini.app` **освобождается**, так что другие треды BB не ждут.

### Рекомендуемая схема разработки (экономия лимита Antigravity)
1. **Исследование, архитектура и план (`/aif-plan`, `/aif-explore`):** запускай тред на `gemini-app` (`gemini-4-neon` или `gemini-4-carbon`, `high`).
2. **Написание кода, отладка, тесты (`/aif-implement`):** делегируй в субтреды `agy` (Antigravity) / `codex` / `claude-code` через `bb_spawn_agent` или нативные команды `bb plugin run aif-chat spawn-worker` / `wait-worker` / `bring-back`.
3. **Код-ревью и верификация (`/aif-review`):** снова на `gemini-app` (`gemini-4-carbon` / `neon`, `high`) через `git_diff` — 0% расхода Antigravity.

## 2. Матрица ролей и моделей для Контент-Завода

| Роль / шаг | Модель (`model`) | Уровень (`reasoningLevel`) |
|---|---|---|
| Брифер / стратег / структура | `gemini-4-hydrogen` или `gemini-4-neon` | `medium` |
| Копирайтер / длинная SEO-статья | `gemini-4-neon` | `medium` или `high` |
| Гуманизация / рерайт (`text-humanization`) | `gemini-4-hydrogen` или `gemini-4-neon` | `medium` |
| Редактор / критик / SEO-аудит / вычитка | `gemini-4-hydrogen` или `gemini-auto` | `medium` (для `auto` — без уровня) |
| Код-ревью / сложные таблицы / схемы | `gemini-4-carbon` | `medium` или `high` |

### Что оставлять на `claude-code` / `codex` / `agy`
- **BrandCore** (требует спец-инструментов плагина `cf_brandcore_set_draft`, `cf_owner_ask`, `cf_session_report`).
- Шаги, которым нужны MCP-серверы (браузер, Blender и т.п.).

## 3. Короткие правила промптов
1. Технические правила JSON Tool Loop писать руками **не нужно** — мост добавляет их сам.
2. Указывай точные относительные пути файлов (`brief.md`, `article.md`, `PLAN.md`) и не проси открывать Canvas.
3. При возврате правок (`transfer` в Контент-Заводе или `bb_tell_thread`) провайдер автоматически возвращается в **тот же чат Gemini** с сохранением контекста.
