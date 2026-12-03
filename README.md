# bb-plugin-gemini-app

**Провайдер Gemini App (обычный режим «Спроси») для BB.**

Подключает десктопное приложение `/Applications/Gemini.app` на macOS как нативный ACP-провайдер в BB — чтобы использовать **отдельные лимиты обычного режима «Спроси»** (не Antigravity) для генерации текстов и правок в контент-заводе (`bb-plugin-content-factory`) и обычных тредах BB.

> [!IMPORTANT]
> **Поддержка и тестирование: только macOS.**
> Плагин **проверялся только на macOS** (Apple Silicon + `/Applications/Gemini.app`). Для работы требуется нативное macOS-приложение `Gemini.app` и системный **macOS Accessibility API** (`AXUIElement`). На Windows и Linux рантайм провайдера не поддерживается и не проверялся (при этом сборка плагина и unit-тесты кроссплатформенны, а на не-macOS хостах провайдер корректно скрывается).

---

## Возможности

- **Работает в свёрнутом окне (`AXMinimized=true`, `active=false`)**: отправка промпта, ожидание ответа, чтение полного Markdown через `copy-button` (с сохранением и восстановлением буфера обмена) и переключение чатов работают без перехвата фокуса.
- **Выбор моделей и уровней рассуждений прямо в BB:**
  - Модели: `Gemini Auto · Ask` (без выбора уровня рассуждений), `Gemini 4 Hydrogen · Ask`, `Gemini 4 Carbon · Ask`, `Gemini 4 Neon · Ask`
  - Уровни рассуждений (`reasoningLevels`): `Medium`, `High` (для `Auto` скрыты, так как `Авто` в `Gemini.app` не имеет переключателя уровня)
- **Продолжение существующих чатов (в т.ч. при 50+ / 500+ чатах):**
  - Каждый BB-тред (`sessionId`) привязывается к конкретному чату Gemini (`ZCHATUUID` + `ZROBINCONVERSATIONID` + `searchHint`) в `~/.gemini-app-bridge/acp-sessions.json`.
  - При отправке правок копирайтеру в тот же тред провайдер возвращает окно точно в нужный чат через 3 уровня: прямой клик в `AXOutline` → O(1)-поиск `gemini_search_row_<ZROBINCONVERSATIONID>` → постраничный скролл сайдбара.
  - Проверено эмпирически на **57 реальных чатах** (включая #50, #56 и #57 чаты и длинный бриф **18 449 символов** одним сообщением).
- **Полный BB Bridge, скиллы BB, AI Factory / AIF Helper и JSON Tool Loop (v0.3.0):**
  - Передаёт системные инструкции BB (`custom-instructions`, `thread-instructions`, каталог `Available bb skills:`) и авто-снимок проекта (`cwd`, `BB_PROJECT_ID`, `BB_THREAD_ID`, дерево файлов, ветку Git, `.ai-factory/`) в первый ход — аналогично `agy` и `pi`.
  - Автоматически подставляет текст явно упомянутого скилла (`$skill` / `/skill`) и показывает список соседних файлов (`ORIGINAL.md`, `references/*.md`), доступных через `read_skill` с параметром `file`.
  - Поддерживает чтение прикреплённых через BB `resource_link` файлов (например `BRANDCORE.md` из корня сайта контент-завода), даже когда `cwd` шага — подпапка `tasks/{id}`.
  - Инструменты поверх чата Gemini: `list_dir`, `read_file`, `read_skill`, `write_files` (lossless Markdown без потерь), read-only `git_diff`, контролируемый `run_command` (с блокировкой опасного `rm` вне `/tmp/` и пробросом `$BB_PROJECT_ID`/`$BB_THREAD_ID`/`$BB_ENVIRONMENT_ID`), а также нативное управление субтредами BB (`bb_spawn_agent`, `bb_wait_thread`, `bb_tell_thread`, `bb_list_threads`, `bb_thread_output`) — для запуска Antigravity (`agy`), Codex, Claude Code и воркеров `aif-helper` прямо из чата Gemini Ask.
  - **Освобождение `window.lock` на время долгих команд и ожидания субтредов:** пока дочерний агент пишет код или гоняет тесты, окно `Gemini.app` свободно для остальных задач и Контент-Завода.
  - В комплекте идёт скилл **`gemini-app-provider`** (`skills/gemini-app-provider/SKILL.md`).
  - Отдаёт нативные карточки `tool_call` / `tool_call_update` в интерфейс BB.
- **Межпроцессная очередь (`~/.gemini-app-bridge/window.lock`):** безопасная сериализация параллельных тредов BB на одно окно `Gemini.app`.
- **Авто-повтор при ложных отказах:** если потребительский Gemini возвращает короткую шаблонную отбойку (*«Я просто языковая модель…»*), CLI автоматически нажимает «Сгенерировать повторно».
- **Никакого обхода авторизации и шифрования:** плагин не трогает токены/Keychain, не расшифровывает `ChatInfo2.store` (читает только открытые метаданные UUID/счётчики) и не меняет файлы внутри `Gemini.app`.

---

## Установка (macOS)

### 1. Собрать и установить локальный мост на Mac с `Gemini.app`

```bash
git clone https://github.com/VKirill/bb-plugin-gemini-app.git
cd bb-plugin-gemini-app
./scripts/install.sh
```

Скрипт скомпилирует `native/gemini-app-cli.swift` → `~/.local/share/gemini-app-bridge/gemini-app-cli`, установит `gemini-app-acp` и пробросит симлинки в `~/.local/bin/`.

### 2. Выдать разрешение Accessibility в macOS

*System Settings → Privacy & Security → Accessibility*:
- Нажмите **`+`** и выберите в **Программы (Applications)** → **`GeminiAppBridge.app`**.
- Так как `GeminiAppBridge.app` — полноценный `.app`-бандл (фоновый `LSUIElement=true`), macOS без проблем добавляет его через `+`, разрешение работает и для BB-демона, и для терминала, и не слетает при обновлениях Homebrew `node`.

Запустите `/Applications/Gemini.app`, войдите в свой Google-аккаунт и при желании сверните окно в Dock (`⌘M`).

Проверка:
```bash
gemini-app-cli status --json
```

### 3. Установить плагин в BB (из GitHub)

```bash
bb plugin install git:https://github.com/VKirill/bb-plugin-gemini-app.git@v0.3.0
```

После установки в BB откройте **Settings → Plugins → Провайдер Gemini App**, проверьте карточку хоста и выбирайте провайдер **Gemini App** (и нужную модель + уровень рассуждений) в тредах и шагах контент-завода.

---

## Ограничения

- **Только macOS** (проверялся только на macOS).
- **Одно окно = последовательная очередь:** параллельные запросы встают в очередь по `window.lock` (по умолчанию до 15 мин ожидания).
- **Нативный режим MCP (опционально, через `gemini-mcp-gateway`):**
  - В потребительском `Gemini.app` можно подключить удалённый StreamableHTTP MCP-коннектор (`Ещё → Настроить → Коннекторы → + Пользовательское`, с OAuth 2.1 + PKCE) — например, наш `Bb Gemini Mcp` (`https://bb.vechkasov.pro/gemini-mcp`), открывающий 12 нативных инструментов (`bb_projects`, `bb_threads`, `bb_agent`, `ws_list_dir`, `ws_read_file`, `ws_write_file`, `ws_git`, `ws_run_command`, `metamcp_discover`, `metamcp_call`, `repowise_query`, `gitnexus_query`).
  - После одноразового включения «Разрешать всегда» для инструментов в `Gemini.app` вызовы выполняются нативно и параллельно **внутри одного хода** даже в свёрнутом окне (`minimized=true`), без многошагового JSON Tool Loop.
  - Включается в настройках плагина BB (**Use Native MCP connector / Нативный MCP-коннектор**, `nativeMcp=true` и `mcpConnector="Bb Gemini Mcp"`) или переменными окружения `GEMINI_APP_NATIVE_MCP=1` / `GEMINI_APP_MCP_CONNECTOR`. При выключенном флаге сохраняется классический JSON Tool Loop. Для Native MCP рекомендуются `Gemini Auto · Ask` или `Gemini 4 Hydrogen · Ask` (`Medium`/`High`).
- **Селекторы UI:** опирается на системные `AXIdentifier` (`tab_stop_model_selector`, `send_button`, `stop_button`, `copy-button`, `sidebar_header_search`, `gemini_search_view`, `sidebar.conversation.<uuid>`), но при крупных редизайнах `Gemini.app` может потребоваться обновление.

---

## Разработка и тесты

```bash
npm install
npm run typecheck
npm test
npm run build
```
