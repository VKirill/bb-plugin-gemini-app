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
  - Модели: `Gemini 4 Hydrogen · Ask`, `Gemini 4 Neon · Ask`, `Gemini 4 Carbon · Ask`, `Gemini Auto · Ask`
  - Уровни рассуждений (`reasoningLevels`): `Low`, `Medium`, `High`
- **Продолжение существующих чатов (в т.ч. при 50+ / 500+ чатах):**
  - Каждый BB-тред (`sessionId`) привязывается к конкретному чату Gemini (`ZCHATUUID` + `ZROBINCONVERSATIONID` + `searchHint`) в `~/.gemini-app-bridge/acp-sessions.json`.
  - При отправке правок копирайтеру в тот же тред провайдер возвращает окно точно в нужный чат через 3 уровня: прямой клик в `AXOutline` → O(1)-поиск `gemini_search_row_<ZROBINCONVERSATIONID>` → постраничный скролл сайдбара.
  - Проверено эмпирически на **57 реальных чатах** (включая #50, #56 и #57 чаты и длинный бриф **18 449 символов** одним сообщением).
- **Скиллы BB (`$skill` / `/skill`) и JSON Tool Loop (v0.2.1):**
  - Извлекает карту BB-скиллов из `<system_instructions>` (`Available bb skills: ... (SKILL.md: ...)`), а также поддерживает резервный поиск в Google Drive (`Мой диск/bb-skills/<slug>/SKILL.md`).
  - Автоматически подставляет текст явно упомянутого скилла (`$skill` / `/skill`) и показывает список соседних файлов (`ORIGINAL.md`, `references/*.md`), которые Gemini может открыть через `read_skill` с параметром `file`.
  - Поддерживает чтение прикреплённых через BB `resource_link` файлов (например `BRANDCORE.md` из корня сайта контент-завода), даже когда `cwd` шага — подпапка `tasks/{id}`.
  - В комплекте с плагином идёт скилл **`gemini-app-provider`** (`skills/gemini-app-provider/SKILL.md`) с рекомендациями по выбору ролей/моделей в Контент-Заводе.
  - Реализует протокол инструментов поверх чата Gemini: `read_file`, `list_dir`, `read_skill`, `write_files` (внутри `cwd` сессии с защитой от path traversal) — чтобы Gemini читал брифы и сохранял готовый Markdown на диск **без потери разметки** (в отличие от `copy-button` обычного текста).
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
bb plugin install git:https://github.com/VKirill/bb-plugin-gemini-app.git@v0.2.1
```

После установки в BB откройте **Settings → Plugins → Провайдер Gemini App**, проверьте карточку хоста и выбирайте провайдер **Gemini App** (и нужную модель + уровень рассуждений) в тредах и шагах контент-завода.

---

## Ограничения

- **Только macOS** (проверялся только на macOS).
- **Одно окно = последовательная очередь:** параллельные запросы встают в очередь по `window.lock` (по умолчанию до 15 мин ожидания).
- **Инструменты работают через JSON Tool Loop (файловые операции в `cwd`):** `read_file`, `list_dir`, `read_skill`, `write_files` исполняются на стороне ACP-моста без запуска шелл-команд или MCP; для полнофункционального кодинга с терминалом и MCP используйте `provider-agy` / `claude-code` / `codex`.
- **Селекторы UI:** опирается на системные `AXIdentifier` (`tab_stop_model_selector`, `send_button`, `stop_button`, `copy-button`, `sidebar_header_search`, `gemini_search_view`, `sidebar.conversation.<uuid>`), но при крупных редизайнах `Gemini.app` может потребоваться обновление.

---

## Разработка и тесты

```bash
npm install
npm run typecheck
npm test
npm run build
```
