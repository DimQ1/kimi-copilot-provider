# Журнал анализа изменений kimi-code → kimi-copilot-provider

Новейшие записи сверху. Каждый анализ начинается от `<to-sha>` предыдущего.
Подробности процесса — в агенте `.github/agents/sync-kimi-code.agent.md`.

## Анализ от 2026-09-03

- **Диапазон коммитов:** `30e7f62d2c2c2fdaef785c544a47d0ade3e9788f` .. `ed215c61cb54f094ee2c45dbfbe70ee997804d94` (148 коммитов, релизы 0.38.0 → 0.40.1)
- **Дата предыдущего анализа:** 2026-08-21
- **Репозиторий kimi-code:** найден как `E:\Learning\kimi-code`, HEAD `ed215c61cb54f094ee2c45dbfbe70ee997804d94` от 2026-09-03
- **Свежесть:** fetch выполнен 2026-09-03; HEAD == upstream (origin/main): локальный main отстаёт на 240 коммитов, анализ вёлся по origin/main; локальных незакоммиченных изменений нет

### ✅ Полезные изменения
| Коммит | Изменение | Почему полезно | Приоритет |
|---|---|---|---|
| `8f2c60b32` | feat(agent-core-v2): support `openai_responses` protocol for kimi provider — зарегистрирована вторая provider-definition `kimi` поверх `openai_responses` (новый `kimiResponsesTrait`), `ProviderTypeSchema` дополнен `openai_responses`, в модельной схеме появилось поле `protocol: z.enum(['anthropic', 'openai_responses'])` | Kimi API теперь официально доступен через OpenAI Responses API (не только Chat Completions). Провайдер использует только Chat Completions (`src/api-client.ts`); Responses API — потенциальный путь для stateful-диалогов/server-side reasoning, стоит отслеживать и оценить | medium |
| `4b044926e` | fix(agent-core-v2): spill oversized tool outputs — единая точка усечения tool-результатов (50k char бюджет на контекст модели), большие выводы выносятся в spill-файлы, в контекст идёт pointer + bounded preview | Принцип применим к провайдеру: tool-результаты из Copilot Chat могут быть огромными и быстро приближать запрос к 100 MiB body-лимиту. В `src/context-tracker.ts`/`src/provider-helpers.ts` стоит рассмотреть бюджет на размер tool-результатов (обрезка с маркером) до отправки | medium |
| `e6a302b31` | feat(agent-core-v2): `KIMI_CODE_INFINITE_RETRY` — бесконечный retry LLM-запросов с honour Retry-After, abort во время backoff работает, context overflow исключён из infinite retry (детерминированная ошибка) | Подтверждает паттерн: abort должен пробивать backoff-ожидания, а context overflow — не retryable. Проверить в `src/api-client.ts`/`src/retry-policy.ts`, что ожидание Retry-After отменяется CancellationToken и что overflow-ошибки не уходят в retry-бюджет | low |
| `74d9bd132` | fix(mcp): send content or structuredContent to the model, never both — итоговая политика: content выигрывает всегда, structuredContent передаётся только при пустом content (никаких size-эвристик — «нет надёжного сигнала, что structured богаче») | Если провайдер когда-либо будет форвардить MCP-результаты, дублирование content+structuredContent удваивает токены. Сейчас MCP-инструменты выполняет Copilot — напрямую неприменимо, но полезно как reference-политика сериализации tool output | low |

### 💡 Полезные промпты / инструкции
| Файл | Что содержит | Почему полезно |
|---|---|---|
| `1ade34517` refactor: ban JSDoc in comment-free packages | Правило: в comment-free пакетах JSDoc запрещён, самодокументируемый код вместо блоков комментариев | Согласуется с best-practice «код — источник истины»; применимо при рефакторингах провайдера |
| `docs/en/configuration/config-files.md` (+ `providers.md`, restyle `494df61ce`) | Обновлённая документация: subagent model pool включён по умолчанию (`971a8b24c`), `default_effort` в `[secondary_model]`, precedence thinking effort для pool-bound субагентов (`ee53d84fb`) | Подтверждает модель precedence для thinking effort; актуальные значения `support_efforts`/`reasoning_effort` сверять с `src/reasoning-effort.ts` при изменениях |
| `19413c280` + `e2e585981` docs: rename permission modes (Always Ask / Ask When Needed / Never Ask) | Переименование режимов разрешений CLI с двуязычными алиасами | Только UX-терминология CLI; к провайдеру отношения не имеет, упомянуто для полноты |

### ❌ Нерелевантные изменения
| Коммит | Изменение | Почему не применимо |
|---|---|---|
| `368b4b740`, `15bf58555`, `4e16f2a86`, `9a715820c`, `f4dc9ba1a`, `41f1eaed9`, `4d5147ba5`, `2102c43dc`, `243f34832`, `ffa877cfd`, `9fa1e77df`, `76c1a7a34` | Большая миграция agent-core-v2 на agent runtime / DI-архитектуру, рефакторинг system prompt | Внутренняя архитектура движка агента; контракт chat API не менялся |
| `a02094691` | remove staleGuard (read-before-edit guard) + retired wire record types | Логика файловых инструментов CLI; провайдер файлы не редактирует |
| `5e57618fc`, `a26fca784` | sessions without valid models, model-validation removal | Управление сессиями CLI; провайдер валидирует модели через собственный `/models` каталог (`src/models-client.ts`) |
| `971a8b24c`, `ee53d84fb`, `bd5e32f68` | secondary-model pool (subagent model pool out of experimental, default_effort precedence) | Модельный пул субагентов CLI; у провайдера нет субагентов — tool-цикл ведёт Copilot Chat |
| `0f44537c1`, `c3bf6f9d2`, `d3b27cc77`, `15f20537c`, `ece96185e`, `8057d30af`, `b6b9b374d`, `496bb6ce4` | tower mode, swarm timeout, worker deaths | Внутренний multi-agent режим CLI |
| `d723cc47e`, `4b9888b73`, `4e7738b73`, `71caabdc6`, `692bb0a40`, `a23ff5635`, `0f39b2cf3`, `c48858609`, `5634cb556`, `dc6028dc6`, `6595955b3`, `09858919c` | kap-server: MCP management plane, attachments, fs:suggest, task detach, workspace add-dir | Серверный транспорт kimi-code; провайдер ходит напрямую в api.kimi.com |
| `7de7b18ee`, `cd7c97b37`, `b17bd61ce`, `33eee4260`, `9c37feb47`, `052e98ec1`, `ff7ed1cc8`, `742e1197a`, `9d2304c23`, `2f1246930`, `58b74cfea`, `f143130c0` | wire journal self-heal/repair, session index, fork, persistence | Сессионная персистентность CLI; провайдер stateless на каждый запрос |
| `f0a609487`, `70e35f5f8`, `411572e16`, `f34b2ecfb`, `75550c568`, `ae7a6dc6f`, `2adc6a1c6` | remote control web tunnel, vscode-расширение kimi-code, ACP server | Отдельные продуктовые поверхности kimi-code |
| `9f866cb7f`, `0faa878f2`, `3b2fc06a9`, `379241e00`, `26dd6ce6a`, `a3b48a727`, `ed215c61c` | telemetry-рефакторинг и события | Внутренняя телеметрия CLI |
| `2bf7ed22d`, `21f7ef64f` | OAuth /auth readiness split, login provisioning | Провайдер аутентифицируется напрямую `sk-kimi-` |
| `ad5f0a5fa`, `0b8808a2c`, `4d7f32e1a`, `7bc5b2027`, `23921e9f2` | AGENTS.md reminders, compaction reminders, background-task notices | Управление системным промптом/памятью CLI-агента |
| `650d12f6c`, `616d51045`, `442b56391`, `eb4cd4b38`, `b6f78f9fc`, `eb4cd4b38-revert` | file history snapshots, config.toml writeback, experimental flags | Конфигурация и снапшоты CLI |
| `82bf0a8dd`, `b4ae7f875`, `d8317d81e`, `ca5cc7621`, `1dc34b46d`, `ea0626ad4` | git porcelain -z, Bash cwd, workspace aliases, heredoc scan, abort listeners | Инструменты CLI (Bash/Edit); у провайдера их нет |
| `44xxxx` releases | `e27ee6089`, `52e8d19db`, `5efca0c31`, `0d45dddc5` ci: release packages; changelog sync 0.39.0–0.40.1 | Релизная рутина |

### ❓ Требует решения пользователя
| Коммит | Изменение | Вопрос |
|---|---|---|
| `8f2c60b32` | `openai_responses` для kimi | Провайдер работает только через Chat Completions. Оставить как есть (Responses API только для OAuth-catalog моделей в kimi-code и не подтверждён для `api.kimi.com/coding/v1`), или добавить экспериментальную поддержку Responses API? Риск: неподдерживаемый endpoint на coding-тарифе |
| `4b044926e` | Бюджет 50k chars на tool-результат | Добавить ли в провайдер обрезку oversized tool-результатов (с маркером усечения) до сборки запроса? Copilot Chat сам не ограничивает размер tool output — большой вывод может упереться в 100 MiB body-лимит. Риск: потеря хвоста tool-вывода, который мог быть нужен модели |

### 📋 План внедрения
1. (по решению) `src/api-client.ts` + `src/retry-policy.ts` → проверить, что backoff-ожидание Retry-After прерывается CancellationToken (паттерн из `e6a302b31`), а context-overflow ошибки не retryable → риск: изменение поведения отмены → проверить `src/test/provider-retry.test.ts`.
2. (по решению) `src/provider-helpers.ts` → добавить бюджет на размер tool-результатов (например, 50k chars) с маркером усечения, до оценки контекста в `src/context-tracker.ts` → риск: усечение нужных данных → проверить `src/test/provider-messages.test.ts` и `src/test/context-tracker.test.ts`.
3. Зафиксировать наблюдение: kimi-code поддерживает `openai_responses` для kimi (`8f2c60b32`) — при появлении Responses API на coding-endpoint оценить поддержку в провайдере отдельной задачей.

**Следующий анализ начинать с:** `ed215c61cb54f094ee2c45dbfbe70ee997804d94`

## Анализ от 2026-08-21

- **Диапазон коммитов:** `249d8faa3447427665185a900926d048213d2ac7` .. `30e7f62d2c2c2fdaef785c544a47d0ade3e9788f` (92 коммита)
- **Дата предыдущего анализа:** 2026-08-14
- **Репозиторий kimi-code:** `E:\Learning\kimi-code`, HEAD `30e7f62d2c2c2fdaef785c544a47d0ade3e9788f` от 2026-08-20 (релизы 0.36.1 → 0.38.0)
- **Свежесть:** fetch от 2026-08-20; HEAD == upstream (origin/HEAD): да; локальных незакоммиченных изменений нет

### ✅ Полезные изменения
| Коммит | Изменение | Почему полезно | Приоритет |
|---|---|---|---|
| `d96b4a014` | fix: fail fast on provider-filtered empty responses — `APIEmptyResponseError` с `finishReason 'filtered'` (content_filter / refusal) теперь non-retryable: раньше retry replay'ил обречённый запрос все попытки, а compaction-loop ещё и shrink'ил вход. Фильтр детерминирован — повтор лишь перезапускает safety-фильтр | Провайдер в `src/api-client.ts` `isRetryableError` и в `src/response-streaming.ts` (`finishReason`) не различает filtered-ответ: пустой ответ с `content_filter` уйдёт в retry-бюджет вместо немедленного fail-fast с понятным сообщением | **high** |
| `6595a6989` | fix(kosong): emit `content: null` for assistant messages with no text — assistant message только с tool_calls сериализовался без ключа `content` (JSON.stringify выбрасывает `undefined`), строгие валидаторы (LiteLLM и подобные) отклоняют 422, «отравляя» сессию. Теперь шлётся `content: null` рядом с `tool_calls`, как у OpenAI | Провайдер формирует assistant-сообщения в `src/provider-helpers.ts` `convertMessages`. Надо проверить, что assistant-сообщение только с `tool_calls` (без текста) сериализуется с `content: null`, а не с отсутствующим ключом — иначе риск 422 на строгих gateway | **high** |

### 💡 Полезные промпты / инструкции
| Файл | Что содержит | Почему полезно |
|---|---|---|
| `157c84f5d` docs: fix thinking-effort examples | Уточнено: `default_effort` действует только если входит в `support_efforts`; у K3 это `low/high/max`; bare `[models]`-entry не наследует метаданные provisioned-записи | Согласуется с маппингом effort в провайдере (`src/reasoning-effort.ts`): low/high/max — единственные валидные уровни K3. Подтверждает корректность текущего маппинга |

### ❌ Нерелевантные изменения
| Коммит | Изменение | Почему не применимо |
|---|---|---|
| `ee564e5ec` | fix(agent-core-v2): persist token counting ledger so resume restores measured context size | Провайдер не восстанавливает сессии из архива — оценка контекста считается заново на каждый запрос в `src/context-tracker.ts` |
| `f13f37904` | fix(agent-core-v2): stop advertising ReadMediaFile to non-multimodal models | Внутренний tool-roster агента CLI; провайдер не публикует собственных инструментов |
| `1cf617d76` | fix(google-genai): preserve Gemini tool-call thought signature | Специфично для Gemini; провайдер работает с Kimi API |
| `8440801de`, `f6736d7c0`, `f492cd7c9` | WaitFor tool, Agent fork param, tower multi-agent | Внутренний агентный цикл kimi-code; у провайдера tool-цикл ведёт Copilot Chat |
| `3d7762003`, `cb8a7e5f8`, `d6021fa03` | OAuth login endpoints, engine /meta, plugin marketplace REST | Аутентификация провайдера — напрямую `sk-kimi-`; OAuth и серверный слой не используются |
| `8c865f481`, `09976b091`, `7475c2e2e` | автообновление native CLI, --web-title, vscode-расширение kimi-code на v2 engine | Релизная рутина и собственное расширение kimi-code — отдельный продукт |
| `67fbcdf1b`, `ee55c4d52`, `3899079a2` | Edit/Write stale-file guard, persist pasted images, config lossy-write guard | Логика файловых инструментов и конфига CLI; провайдер не редактирует файлы сам |

### ❓ Требует решения пользователя
| Коммит | Изменение | Вопрос |
|---|---|---|
| `6595a6989` | `content: null` для assistant+tool_calls | Провайдер в `convertMessages` уже пропускает пустые assistant-сообщения (есть фильтр), но сообщение с `tool_calls` без текста сериализуется как есть. Стоит ли явно выставлять `content: null` для совместимости со строгими gateway, или текущее поведение (Kimi API принимает) оставить? Риск: 422 на self-hosted OpenAI-compatible endpoint |

### 📋 План внедрения
1. `src/api-client.ts` `isRetryableError` + `src/response-streaming.ts` → распознавать `finish_reason === 'content_filter'` (или SDK `finish_reason` в ошибке) и считать non-retryable: fail-fast с понятным сообщением вместо сжигания retry-бюджета → риск: изменение классификации ошибок → проверить `src/test/provider-retry.test.ts` и `src/test/response-body.test.ts`.
2. `src/provider-helpers.ts` `convertMessages` → для assistant-сообщения с `tool_calls` и пустым текстом выставлять `content: null` (не отсутствующий ключ) → риск: строгие gateway 422 → проверить `src/test/provider-messages.test.ts`.

**Следующий анализ начинать с:** `30e7f62d2c2c2fdaef785c544a47d0ade3e9788f`

## Анализ от 2026-08-14

- **Диапазон коммитов:** `d8f455d6942280cce2c8a93795515494d4b9e231` .. `249d8faa3447427665185a900926d048213d2ac7` (150 коммитов)
- **Дата предыдущего анализа:** 2026-07-30
- **Репозиторий kimi-code:** найден как `E:\Learning\kimi-code` (клонирован заново: прежняя папка `E:\Learning\kimi-code` отсутствовала, структура верифицирована — `pnpm-workspace.yaml`, `packages/kosong`, корневой `AGENTS.md`), HEAD `249d8faa3447427665185a900926d048213d2ac7` от 2026-08-14
- **Свежесть:** свежий clone; HEAD == upstream (origin/main): да; локальных незакоммиченных изменений нет

### ✅ Полезные изменения
| Коммит | Изменение | Почему полезно | Приоритет |
|---|---|---|---|
| `30f56a2d2` | fix(agent-core-v2): disable SDK-internal retries that blocked cancellation. OpenAI/Anthropic SDK клиенты по умолчанию `maxRetries=2` со sleep, не наблюдающим AbortSignal — скрытые попытки невидимы движку, дублируют retry-бюджет и блокируют Ctrl+C. Клиенты строятся с `maxRetries: 0`, чтобы retryable-ошибки сразу всплывали в собственный retry-слой | Провайдер использует `new OpenAI({ apiKey, baseURL })` (src/api-client.ts:107) **без** `maxRetries: 0`, при этом имеет собственный retry-слой (`maxRetries: 1`). SDK молча делает до 2 скрытых ретраев, которые не учитывают CancellationToken и дублируют бюджет — ровно та же проблема. Добавить `maxRetries: 0` в конструктор | high |
| `c0b61c6e5` | fix(agent-core-v2): count compaction tokens on the full-request basis — tokensBefore/tokensAfter теперь включают system prompt и non-deferred tool schemas (единый measured-anchor basis), чтобы размер контекста не «проваливался» к messages-only оценке между обменами | Провайдер оценивает токены контекста в `src/context-tracker.ts`. Стоит проверить, считается ли полный запрос (system prompt + tool schemas) или только сообщения — несогласованность даёт неверные предупреждения о пороге контекста | high |
| `fe3cdae5f` | fix(agent-core-v2): drop interrupted thinking-only assistant messages at step settle — assistant message только с unsigned thinking (без content/tool_calls) сериализуется в сообщение без полей, и строгие gateway отклоняют запрос 400 | Провайдер при auto-continue строит partial assistant message (`buildPartialContinuationMessage`) с `reasoning_content`, но потенциально без `content` — риск 400 на строгом gateway. Проверить, что при пустом content message не отправляется «пустым» | medium |
| `21185447f` | feat(agent-core-v2): tokenCounting service with strategy config and measured anchors | Идея выносить стратегию подсчёта токенов в конфиг и калибровать по измеренным якорям — провайдер сейчас использует грубую эвристику chars/3.5 | low |

### 💡 Полезные промпты / инструкции
| Файл | Что содержит | Почему полезно |
|---|---|---|
| `AGENTS.md` (корневой, kimi-code) | Coding rules: optional-свойства объектов передавать `undefined` напрямую (не через conditional spread); тип optional не дублировать `| undefined`; внутренние методы с одним параметром не оборачивать в options-объект ради стиля; тесты добавлять в существующий файл компонента, а не плодить новые файлы; «код, а не документация — источник истины» | Набор TypeScript best-practices, прямо применимых к провайдеру при рефакторингах и новых правках |

### ❌ Нерелевантные изменения
| Коммит | Изменение | Почему не применимо |
|---|---|---|
| `packages/kosong` — изменений нет в диапазоне | LLM/провайдер-абстракция не менялась | Контракт chat-completions/SSE/usage/ошибки на уровне kosong стабилен — для провайдера API-поверхность не изменилась |
| `249d8faa3`, `cb30a7799`, `eb72aebee`, `325913a53`, `619564dcf`, `510fbe7ec`, `26a37f30a`, `071b6a50d`, `6f1cd7ca2` и др. | kap-server: interaction ids, /tasks поля, лимиты экспорта, WebSocket heartbeat, REST envelope, v2 sessions API, message history | Серверный транспорт и сессионный слой; провайдер ходит напрямую в api.kimi.com по sk-ключу |
| `6be26978b`, `c9bfe8b2c`, `101c4d199`, `7b2784b9b`, `af43c5226`, `98ee35afd` | subagent model pool, session titles, custom agent identity, subagent UI | Внутренняя модель агента CLI; у провайдера tool-цикл ведёт Copilot Chat |
| `0abcd00f7`, `ec84a6f9a`, `68ba740eb`, `ef6108400` | Computer Use, WebBridge, pi-tui, fullscreen tui_mode | Возможности CLI/TUI, вне chat API |
| `4a93f70aa`, `102984aa6`, `2ee6e4312`, `437a1b8ba`, `0b2e803d5`, `96f77fe39`, `74c321e4c`, `c32e661fa` | OAuth, MCP auth/status/structuredContent | Провайдер аутентифицируется напрямую `sk-kimi-`, MCP не использует |
| `7cd64766c`, `119a33f7f`, `f412e105b`, `1328b3203`, `75395f6ab`, `e6a655e10`, `8c766a6c3`, `1414d4602` и др. | minidb, transcript, ACP server, DI/L3/Feature-архитектура agent-core-v2 | Внутренняя архитектура движка агента |
| `5912d4c7d`, `e3570280b` | file-watcher fixes (Windows drive-root/UNC; chokidar fd-бюджет) | Провайдер не владеет file watcher'ом — это делает VS Code; проблемы chokidar/fd к расширению неприменимы |
| `f8a88c1bd`, `d9ec566e5`, `dc8db90cd`, `476787fec`, `51ef78b8c`, `2a4990182`, `c60e3e301` и др. | docs/changelog sync, release-рутина, документация | Релизная рутина kimi-code |

### ❓ Требует решения пользователя
| Коммит | Изменение | Вопрос |
|---|---|---|
| `30f56a2d2` | SDK-internal retries (`maxRetries: 0`) | Провайдер уже имеет собственный retry-слой. Установить ли `maxRetries: 0` у OpenAI-клиента сейчас (устраняет скрытые ретраи + ускоряет отмену), или текущее поведение оставить? Риск: собственный retry-слой начнёт обрабатывать те 429/5xx, которые раньше молча поглощал SDK |

### 📋 План внедрения
1. (по решению выше) `src/api-client.ts:107` → `new OpenAI({ apiKey, baseURL, maxRetries: 0 })` → риск: учащение видимых ошибок на transient 429/5xx, которые теперь пойдут в собственный retry-policy → проверить unit-тестами `src/test/api-client.test.ts` и вручную на 429.
2. `src/context-tracker.ts` → проверить, включает ли оценка токенов system prompt + tool schemas; при расхождении — привести к full-request basis как в `c0b61c6e5` → риск: сдвиг пороговых предупреждений → проверить `src/test/context-tracker.test.ts`.
3. `src/provider-helpers.ts` (`buildPartialContinuationMessage`) → при пустом видимом `content` не отправлять assistant message, несущий только `reasoning_content` → риск: 400 от строгого gateway → проверить unit-тестами в `src/test/provider-messages.test.ts`.

**Следующий анализ начинать с:** `249d8faa3447427665185a900926d048213d2ac7`

## Анализ от 2026-07-30

- **Диапазон коммитов:** `f8ec3d1656326eecc2bc2fb6a1163d351bb596cc` .. `d8f455d6942280cce2c8a93795515494d4b9e231` (14 коммитов)
- **Дата предыдущего анализа:** 2026-07-29
- **Репозиторий kimi-code:** найден как второй корень multi-root workspace (`e:\Learning\kimi-code`, структура верифицирована: `pnpm-workspace.yaml`, `packages/kosong`, корневой `AGENTS.md`), HEAD `d8f455d6942280cce2c8a93795515494d4b9e231` от 2026-07-30
- **Свежесть:** fetch выполнен; HEAD == upstream (origin/main): да; локальных незакоммиченных изменений нет

### ✅ Полезные изменения
—

### 💡 Полезные промпты / инструкции
| Файл | Что содержит | Почему полезно |
|---|---|---|
| `packages/kosong/src/errors.ts` + `packages/agent-core-v2/src/kosong/contract/errors.ts` (коммит `dbb69a267`, откачен `1896d1a13`) | Классификатор `isImageFormatError`: production-фраза Kimi «Unsupported image. Please try another one.» не матчилась паттерном `unsupported image (?:url\|format\|type)`; добавлен standalone-паттерн `/unsupported image(?=\s*(?:[.!?]\|$))/` с lookahead-границей, чтобы «unsupported image size/count» НЕ классифицировались как формат | Провайдер имеет деградацию медиа (`onRequestTooLarge` → `stripImagesToMarkers`), но НЕ распознаёт 400 «Unsupported image.» как детерминированное отклонение изображения: такой запрос падает фатально. Паттерн (с откатом — значит, в kimi-code ещё спорят о форме, но сам production-кейс подтверждён) стоит учесть при реализации image-format fallback в `src/error-handlers.ts` / `src/api-client.ts`. Формулировку и границу lookahead можно взять как есть |

### ❌ Нерелевантные изменения
| Коммит | Изменение | Почему не применимо |
|---|---|---|
| `dbb69a267` + `1896d1a13` | fix(kosong) «Unsupported image.» + его revert | Взаимно гасятся в диапазоне; net-изменения в kosong нет. Учтено выше как идея для промптов/классификатора, а не как код к переносу |
| `d8f455d69`, `37d9bdc58`-стиль | docs(changelog): синк changelog 0.31.0 (#2404) | Релизная рутина kimi-code |
| `479403e70`, `0f3b106c4`, `6d0a04648` | apps/vscode: релиз 0.6.6, переформулировка sign-in, доступность sign-in с no-models экрана | Официальное VS Code расширение Kimi — отдельный продукт, не наш провайдер |
| `ea81c9a3c` | kap-server: `GET /oauth/userinfo` с профилем managed-аккаунта (#2363) | Серверный OAuth-путь; провайдер ходит напрямую в api.kimi.com по sk-ключу |
| `bc28e9d80` | ci: релиз пакетов 0.31.0 (#2342) | CI-инфраструктура |
| `d36f4c58f` | agent-core-v2: удаление experimental fault-injection домена (#2399) | Внутренний тестовый механизм движка; у провайдера нет requester-цикла движка |
| `d10b1c130` | agent-core-v2: cold-miss для кэш-записей read-model без обязательных полей (#2395) | Кэш метаданных сессий сервера; вне контракта chat API |
| `40172c7ca` | Унификация host identity (`X-Msh-Platform`, `productName`) в OAuth/telemetry/kap-server (#2382) | Заголовки managed-OAuth транспорта; провайдер не использует OAuth device flow. Потенциально интересно, только если захотим идентифицировать провайдер в API через свои X-Msh-* заголовки — решение за пользователем, сейчас не требуется |
| `691ec4679` | TaskOutput tool: убраны блокирующие block/timeout параметры (v1+v2) (#2379) | Tool-семантика движка агента; в Copilot Chat tool-цикл ведёт VS Code, провайдер лишь транслирует tool definitions |
| `fa2c5ce18` | Plugin-contributed custom agents (#2365) | Плагинная система CLI, не API |
| `02d77b20d` | Плагины: `systemPrompt`/`systemPromptPath` в manifest (#2314) | Формирование системного промпта CLI; провайдер передаёт сообщения Copilot как есть |

### ❓ Требует решения пользователя
| Коммит | Изменение | Вопрос |
|---|---|---|
| `dbb69a267` (reverted `1896d1a13`) | Production-фраза Kimi «Unsupported image. Please try another one.» (400) подтверждена как детерминированное отклонение формата изображения | Реализовать ли в провайдере классификатор image-format ошибок (400 с `unsupported image` в теле) с автоматическим fallback — пересылка через `stripImagesToMarkers` по аналогии с onRequestTooLarge? Или ограничиться понятным сообщением пользователю «изображение не поддерживается, удалите вложение»? |

### 📋 План внедрения
1. (по решению выше) `src/api-client.ts` → добавить `isImageFormatError(err)` (400 + `unsupported image`/`does not represent a valid image`/`could not process image` в теле, с lookahead-границей как в kosong) → при совпадении вызывать деградацию `onRequestTooLarge`-подобным хуком или вернуть дружественное сообщение → риск: ложные срабатывания на иных 400 → проверить unit-тестами в `src/test/provider.test.ts` с мок-телами Kimi.
2. — (остальные изменения диапазона не требуют внедрения: `packages/kosong` net-код не изменился, контракт chat-completions, SSE, токены и модели не затронуты)

**Следующий анализ начинать с:** `d8f455d6942280cce2c8a93795515494d4b9e231`

## Анализ от 2026-07-29

- **Диапазон коммитов:** `cdbd33c13c7f5cd4c49ec112ee4313b3938a7752` .. `f8ec3d1656326eecc2bc2fb6a1163d351bb596cc` (13 коммитов)
- **Дата предыдущего анализа:** 2026-07-28
- **Репозиторий kimi-code:** найден как соседняя папка `../kimi-code` относительно корня провайдера (`E:\Learning\kimi-code`, структура верифицирована: `pnpm-workspace.yaml`, `packages/kosong`, корневой `AGENTS.md`), HEAD `f8ec3d1656326eecc2bc2fb6a1163d351bb596cc` от 2026-07-29
- **Свежесть:** fetch выполнен; HEAD == upstream (origin/main): да; локальных незакоммиченных изменений нет

### ✅ Полезные изменения
—

### 💡 Полезные промпты / инструкции
| Файл | Что содержит | Почему полезно |
|---|---|---|
| `AGENTS.md` (коммит `ceaa96942`) | Дополнена карта проекта: `apps/kimi-inspect` (веб-инспектор debug-поверхности kap-server), `packages/kap-server` (контракт op-batch sequencing для transcript), `packages/minidb` (встроенное хранилище с полнотекстовым поиском) | Носит чисто навигационный характер для монорепо kimi-code; для провайдера ценности нет — он не работает с kap-server. Пригодится только если решим строить похожий debug-инструментарий |

### ❌ Нерелевантные изменения
| Коммит | Изменение | Почему не применимо |
|---|---|---|
| `f8ec3d165` | docs: правка мёртвых якорных ссылок в en/zh документации (#2348) | Внутренняя документация kimi-code |
| `b850c5f8f` | fix(node-sdk): проброс applyPersistedSecondaryModel в agent-core-v2 (#2345) | Архитектура node-sdk/secondary model, вне контракта Kimi API |
| `37d9bdc58` | docs(changelog): синхронизация changelog 0.30.0 (#2343) | Релизная рутина |
| `efac96c8a` | feat(agent-core): кастомные agent-файлы и secondary model на v1-движке (#2232) | Возможности движка агента, не API моделей |
| `16c7189bd` | ci: релиз пакетов (#2244) | CI-инфраструктура |
| `973e2a008` | chore: очистка changeset'ов перед релизом (#2335) | Релизная рутина |
| `67dd03149` | feat(tui): настраиваемая статусная строка футера (#2255) | TUI kimi-code, к VS Code расширению не относится |
| `ceaa96942` | feat(kap-server): глобальный поиск сообщений (literal и live-session режимы) (#2321) | Серверный поиск по сессиям; провайдер работает только с chat-completions API |
| `f79fde2b9` | feat(node-sdk): миграция поверхности SDK на agent-core-v2 (#2262) | Внутренняя архитектура SDK |
| `d88b3775c` | fix(agent-core-v2): учёт отклонённых валидацией tool-вызовов в repeat breaker (#2317) | Логика движка агента (защита от зацикливания tool calls); в VS Code tool-цикл ведёт Copilot Chat, а не провайдер |
| `de0ba9d06` | fix(agent-core): то же исправление для v1-движка (#2313) | Аналогично — внутренняя логика движка |
| `d03a4886f` | feat(server): снятие лимита 50 MiB на загрузку файлов, стриминг на диск (#2312) | Файловые аплоады kap-server, не chat API; на наш 100 MiB request-body лимит не влияет |
| `b0f43aea2` | feat(oauth): структурированные строки managed-usage (#2300) | OAuth/биллинг kimi-code CLI; провайдер аутентифицируется напрямую через `sk-kimi-` ключ |

### ❓ Требует решения пользователя
—

### 📋 План внедрения
1. — (изменений для внедрения нет: в диапазоне не затронут `packages/kosong`, контракт chat-completions API, SSE-стриминг, подсчёт токенов и модели не менялись)

**Следующий анализ начинать с:** `f8ec3d1656326eecc2bc2fb6a1163d351bb596cc`
## Анализ от 2026-07-28

- **Диапазон коммитов:** `a9af42e6987044e0ec8d21cfe693dfe96e21f1a4` .. `cdbd33c13c7f5cd4c49ec112ee4313b3938a7752` (6 коммитов)
- **Дата предыдущего анализа:** нет (первый запуск; точка отсчёта — блок «Точка отсчёта (инициализация)» ниже)
- **Репозиторий kimi-code:** найден как второй корень multi-root workspace (`e:\Learning\kimi-code`, структура верифицирована: `pnpm-workspace.yaml`, `packages/kosong`, корневой `AGENTS.md`), HEAD `cdbd33c13c7f5cd4c49ec112ee4313b3938a7752` от 2026-07-28
- **Свежесть:** fetch выполнен; HEAD == upstream (origin/main): да; локальных незакоммиченных изменений нет

### ✅ Полезные изменения
| Коммит | Изменение | Почему полезно | Приоритет |
|---|---|---|---|
| `cdbd33c13c7f5cd4c49ec112ee4313b3938a7752` | kosong: 429 с исчерпанной квотой (Moonshot `exceeded_current_quota_error`, OpenAI `insufficient_quota`, billing-паттерны в тексте) выделен в отдельный `APIProviderQuotaExhaustedError`: fail fast вместо 10 ретраев (~3 мин «зависания»), исключён из retry/rate-limit логики, в телеметрии — `quota_exhausted`. Распознавание вынесено в vendor-hook `convertError` (Kimi — `classifyKimiQuotaError`, включая путь Anthropic-транспорта и in-stream SSE error events без HTTP-статуса) | Провайдер напрямую проксирует Kimi API: при исчерпании квоты/баланса пользователь сейчас может получать неразличимую от rate-limit ошибку. Стоит различать quota-429 и transient-429 в `src/error-handlers.ts` / `src/api-client.ts` (по `error.type` / `error.code` / billing-формулировкам в теле ответа, включая SSE error-кадры) и показывать пользователю понятное сообщение «квота исчерпана, пополните баланс» вместо generic-ошибки | high |

### 💡 Полезные промпты / инструкции
| Файл | Что содержит | Почему полезно |
|---|---|---|
| `.agents/skills/gen-changesets/SKILL.md` (kimi-code) | Дисциплина версионирования: bump-уровни, обязательный ченджлог, запрет major без подтверждения пользователя | Созвучно правилу провайдера «всегда бампать patch в `package.json` перед сборкой .vsix и вести CHANGELOG.md»; можно позаимствовать явный чек-лист перед релизом |
| `AGENTS.md` (kimi-code, раздел General Coding Rules) | «Не чинить реализацию под старый тест, если тест упал из-за правки пользователя — сначала чинить тест»; «не плодить новые тестовые файлы, добавлять в существующие» | Прямо применимо к `src/test/` провайдера (provider.test.ts, context-tracker.test.ts и др.) |

### ❌ Нерелевантные изменения
| Коммит | Изменение | Почему не применимо |
|---|---|---|
| `e55608845` | packages/tree-sitter-bash: чисто-TS парсер bash + сервис bashParser в agent-core-v2 | Внутренний инструмент CLI (permission matching для Bash tool); провайдер не исполняет шелл-команды |
| `7e30add44` | kap-server: глобальный endpoint `fs:mkdir` | Провайдер не ходит в kap-server API, работает напрямую с `api.kimi.com` |
| `77618e38c` | kap-server: облачная телеметрия engine-событий | Серверная инфраструктура CLI; у провайдера своя локальная статистика usage в `globalState` |
| `a77ee0382` | agent-core-v2: домен hostIdentity (productName / replyStyleGuide в системном промпте) | Касается системного промпта CLI-агента; провайдер передаёт сообщения Copilot Chat как есть, системный промпт не формирует |
| `3b017821c` | kap-server: `secondary_model` в config API | Конфиг CLI-сервера; у провайдера своя per-model конфигурация через `kimiCopilot.modelConfigs` |

### ❓ Требует решения пользователя
| Коммит | Изменение | Вопрос |
|---|---|---|
| `cdbd33c13c7f5cd4c49ec112ee4313b3938a7752` | Классификация quota-429 по vendor-hook: сигнатуры Kimi (`exceeded_current_quota_error`, billing-формулировки) | ✅ **РЕШЕНО 2026-07-28:** пользователь одобрил внедрение — реализовано в v1.9.2 (см. статус в плане ниже). |

### 📋 План внедрения
1. `src/error-handlers.ts` → добавить классификатор `isQuotaExhaustedError`: поиск `exceeded_current_quota_error` / `insufficient_quota` в `error.type`/`error.code` тела ответа + fallback на billing-паттерны в тексте сообщения → риск: ложные срабатывания на нестандартных gateway → проверить unit-тестами в `src/test/provider.test.ts` с мок-телами Kimi/OpenAI.
2. `src/api-client.ts` → при quota-429 показывать отдельное сообщение («квота/баланс исчерпаны», ссылка на консоль Kimi) и НЕ ретраить/не глотать как transient rate limit; учесть SSE error-кадры без HTTP-статуса → риск: формат SSE-ошибок Kimi API может отличаться → проверить вручную на исчерпанном/тестовом ключе или мок-стримом.
3. `CHANGELOG.md` + бамп patch-версии `package.json` при внедрении → по AGENTS.md провайдера.

**Статус внедрения (2026-07-28):** ✅ выполнено в v1.9.2 — шаги 1–3 реализованы (`isQuotaExhaustedError` + `QuotaExhaustedHandler` в `error-handlers.ts`, fail-fast в `api-client.ts`, 7 новых тестов, 99 passing, CHANGELOG + версия 1.9.2).

**Следующий анализ начинать с:** `cdbd33c13c7f5cd4c49ec112ee4313b3938a7752`

---

## Точка отсчёта (инициализация)

- **Дата инициализации:** 2026-07-28
- **HEAD kimi-code на момент инициализации:** `a9af42e6987044e0ec8d21cfe693dfe96e21f1a4` (2026-07-27, `docs(changelog): sync 0.29.2`)
- Следующий анализ должен начинаться с этого sha: `git log a9af42e..HEAD -- packages/kosong packages/agent-core packages/kap-server`.
- История до этой точки не анализировалась. Если нужен ретроспективный анализ — запустить отдельно с явным диапазоном.