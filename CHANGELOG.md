# Changelog

## 3.27.0 — свои работники живут вне репозитория (2026-12-22)

- **Вторая папка работников: `<инстанция>/genome/` (`cell/src/genomes.ts`).** Раньше движок искал работников только у
  себя, и чужой работник попадал в наш код: `git pull` конфликтовал со списком работников, а новый релиз его терял.
  Теперь папка лежит рядом с данными машины и может быть своим приватным репозиторием или ссылкой на него.
- **Второго списка нет.** Строки маршрутизации своих работников читаются из их манифестов, `registry/cells.toml`
  не меняется.
- **Занятое имя не подменяет нашего работника.** Работает поставленный, свой показан в `health` красным. Релиз,
  который принёс такое совпадение, не включится. Манифест, который не разбирается, останавливает одного работника.
- **`stem-cell check [работник]`** — типы, тесты и «код только в `steps/`» для своих работников.
- **`pump <имя>` с опечаткой теперь отказ.** Раньше неизвестное имя молча означало «все работники».
- Кузнец (`cell-smith`) проверял черновик в папке движка, а писал его в папку инстанции; на установке, где это
  разные папки, проверка не нашла бы файлов. Исправлено, на живой модели не прогонялось.

## 3.26.0 — метка доверия и пример с Aegis (2026-12-22)

- **Сообщение несёт метку доверия (`stemcell.trust`, `cell/src/trust.ts`).** Уровни `high`, `low`, `quarantined` и
  причины. Метка только понижается: прогон начинает с метки своего сообщения, шаг может понизить её полем `trust`
  в результате, поднять не может. Нет метки или она не читается — `low`. Шаг с моделью, у которого есть `tools` или
  `mcp_tools`, понижает прогон сам; Codex понижает всегда, потому что читает файлы и без них. Ответ, сохранённый для
  повтора, хранит свою метку.
- **`high` на выходе — только по двум словам.** Манифест просит (`trust = "carry"`), машина разрешает (`trust_carry`
  в `config/organism.json`). Иначе работник отдаёт `low`, поэтому данные, прошедшие через файл, не становятся чище.
  Список в `out/config/organism.json` заменяет поставленный, пустой отзывает доверие.
- **`examples/aegis` — платёж через Aegis.** Четыре работника, записанные ответы Knowledge Index, настоящий код Aegis
  и выдуманный банк. Ключ банка есть только у шлюза, у платящего работника нет сети. `npm test` гоняет ту же
  линию с заменой шлюза, без Python. Счёт занимается до платежа; падение шлюза между двумя записями проверено.
- Метка не подписана: она защищает от отравленного текста, а не от процесса, который может писать в очередь.

## 3.25.1 — работник не видит чужих секретов (2026-12-18)

- **Процесс работника забывает секреты, которые объявили только другие работники.** Один `.env` кормит все
  юниты инстанции, и раньше пароль почты был в окружении у каждого. Манифест уже называет нужные имена
  (`[health] env`); при старте `stem-cell cell <имя>` из окружения убираются имена, объявленные только в чужих
  манифестах, и ключ подписи движка. Имя, которого нет ни в одном манифесте, остаётся: оно может быть нужно
  CLI модели. Не помогает там, где несколько работников живут в одном процессе (`pump`, `run`).

## 3.25.0 — у модели нет рук: проверка безопасности перед чтением чужой почты (2026-12-17)

Повод — проверка перед подключением к ящику поддержки. Каждая находка сначала подтверждена на живой машине.

- **Claude CLI: список разрешений вместо списка запретов (`medium/src/model-cli.ts`).** Было запрещено шесть
  инструментов, всё остальное открыто. Замер: шаг с моделью прочитал файл вне своей папки и видел сервисы
  аккаунта владельца — почту, календарь, облачные триггеры. Теперь `--tools "" --strict-mcp-config
  --setting-sources ""`: ни инструментов, ни сервисов, ни настроек владельца. Побочно пустой вызов подешевел
  с $0.69 до $0.02–0.06 — в контекст каждого работника грузилась вся настройка владельца.
- **Шаг просит чтение явно.** `tools = ["Read","Glob","Grep"]` и `read_dirs = ["{{config.territory}}"]` в
  манифесте; вне названных папок чтение отклоняет сам CLI. Записи, команд и сети в каталоге нет.
- **Внешние сервисы — поимённо.** `mcp_tools = ["mcp__atlassian__getJiraIssue"]`; как дойти до сервиса,
  говорит файл машины `out/config/mcp/<cell>.json`. Целый сервер разрешить нельзя. Замер: названный
  инструмент вызвался, соседний того же сервера отклонён.
- **Codex в клетке (`medium/src/model-codex.ts`).** `-s read-only` запрещает писать, но не читать: шаг
  прочитал чужой файл. У Codex нет режима «без инструментов», поэтому весь CLI запускается в bubblewrap с
  корнем, где есть только системные программы, его собственная папка, папка для ответа и папка шага.
  Включено по умолчанию; нет bubblewrap — вызова нет. Отключить можно только явно: `STEM_CELL_CODEX_JAIL=off`.
- **Файлы пишет движок, а не модель (`files_to`, `cell/src/files.ts`).** Четыре работника просили модель
  «записать файлы», а писать ей было нечем. Теперь модель возвращает файлы блоками `=== file: имя ===`, слой 2
  пишет их в названную папку и отказывает пути наружу; сама папка тоже проверяется — она собрана из сообщения.
  Переписаны промпты `day-brief`, `ticket-triage`, `jira-spec-drafter`, `cell-smith`; на живой модели эти
  четыре работника после правки не прогонялись.
- **Песочница: домашняя папка пуста.** Раньше она была только для чтения — `~/.ssh` и чужие `.env` читались.
  Теперь внутри остаются релиз, node, инстанция и состояние CLI модели.
- **Пароль на консоль.** `STEM_CELL_CONSOLE_PASSWORD` — и все страницы, кроме `/_health`, спрашивают его
  (диалог браузера или `Authorization: Bearer`). Токен действий сравнивается за постоянное время.

Что меняется для стоящих установок: Codex-машине нужен `bubblewrap`; работник, который рассчитывал на
подключённые к аккаунту сервисы или личные skills владельца, их больше не видит.

## 3.24.0 — тень сравнивает решение, а не текст; черновик кода с первого прогона (2026-12-17)

Повод — разбор `trevhud/rote` (Apache-2.0): там кодовую версию навыка пишут заранее и сверяют с оригиналом по полям.

- **Сравнение по полям (`cell/src/compare.ts`, блок `[steps.compare]`).** Тень сравнивала ответы модели и кода
  хешем целиком. Шаг с моделью отдаёт сырой текст со свободными полями («почему»), поэтому совпадения не могло
  быть ни у одного настоящего шага: окно, которое разрешает ai → code, не набиралось никогда. Теперь шаг называет
  поля-решение (`equal = ["fit"]`, записи по `key = "id"`), формулировки могут расходиться. Три ответа, а не два:
  нечего сравнивать — «не судили», в окно не идёт. При расхождении журнал называет, где (`differs: b.fit`).
  Без блока `compare` сравнение прежнее, хешем.
- **Расхождение в тени — измерение, а не тревога.** Код неисправности `S0-canary-divergence` теперь только у
  канарейки (застывший шаг поплыл). Черновик, который ошибается, уже записан в журнал как `shadowMatched=false`.
- **`lead-triage` 0.3.0: первый шаг в тени.** `judge` — `executor = "shadow"`: вердикт по-прежнему даёт модель,
  рядом бесплатно отвечает `steps/judge-code.ts` (правила промпта списками слов на LV/RU/EN), сравнение по `fit`.
  Черновик написан до окна стабильных прогонов: модель оплачена в любом случае, а так каждый прогон ещё и
  говорит, какая доля суждения — правила. Доля согласия на живых заказах пока не измерена.
- **`cell-smith`:** шаг с моделью, который выбирает из закрытого набора, рождается как `shadow` с черновиком кода
  и блоком `compare`.
- `docs/PRIOR_ART.md`: rote и workcompiler.

## 3.23.0 — страница прогонов, MCP и песочница ОС (2026-12-17)

Три вещи, которые есть почти у всех похожих проектов и не было у нас (сравнение с 26 проектами, 2026-12-17).

- **Страница прогонов (`runs-page`, вкладка Runs).** Все прогоны всех работников, свежие сверху: шаги, кто делал
  каждый (код или модель), время, цена, исход. Фильтры в адресе: `?status=failed&cell=lead-triage`. Считает
  слой 2 — новое наблюдение `runs` (`runsView` в `cell/src/observe.ts`): один журнал, группировка по прогону,
  худший исход наверху. Показы страниц (`serve:…`, `view:…`) тоже прогоны; они скрыты, пока не попросишь
  (`?pages=1`), иначе каждая открытая вкладка заваливает список. Страница только рисует.
- **MCP (`stem-cell mcp`, `cell/src/mcp.ts`).** Сервер на stdio, только чтение: `workers`, `runs`, `waiting`.
  Те же наблюдения, что у страниц. Запустить работу или потратить деньги через него нельзя — это отдельное
  решение, и под MCP оно спрашивало бы человека. Протоколы 2025-06-18/03-26/2024-11-05 и `server/discover`
  (2026-07-28, без сессии). Под MCP stdout — это протокол, поэтому всё для человека уходит в stderr.
- **Песочница ОС (`cell/src/sandbox.ts`).** `"sandbox": {"mode": "bwrap"}` в `config/organism.json` или
  `out/config/organism.json` — и `stem-cell cell <name>` перезапускает себя внутри bubblewrap: система только
  для чтения, свой `out/cells/<name>` и `runs/<name>` на запись, общие хранилища `out/` на запись, чужие папки и
  `out/config` только для чтения, `--unshare-net` для работников из `sandbox.offline`, территория — из
  `sandbox.writable`. Нет bubblewrap при `mode=bwrap` — работник не стартует. Повод выбрать bubblewrap, а не
  systemd: на ноутбуке владельца `ProtectSystem`/`ProtectHome` в пользовательских юнитах молча не работают
  (проверено 2026-12-17). Остановка идёт группе процессов: сигнал одному bwrap убивал работника без
  завершения прогона. Сеть по умолчанию открыта: чтение сайтов пока не объявляется в манифесте.
- `VERSION` догнал `package.json` (стоял 3.20.0).

## 3.22.0 — GetaPro: цена отклика от рынка минус 10%, вилка в форме (2026-11-03)

- **`lead-letter` 0.2.0.** Модель больше не придумывает цену в письме. Отдельно от письма она оценивает, сколько
  рынок Латвии взял бы за ВСЮ работу по заказу (`price`: fixed/range, `marketFrom`–`marketTo`, `basis`), а код
  снимает `undercut` (10%) и округляет. Сумма денег в тексте письма — отказ (повод: «первый шаг за 150 EUR» на
  приложение фитнес-клуба). Нет оценки — письмо живёт, цену называет владелец.
- **`tg-desk` 0.2.0.** В сообщении — цена или вилка и «как считала». `/send_<id>` шлёт предложенное;
  `/send_<id>_<цена>` — одной ценой; `/send_<id>_<от>_<до>` — своей вилкой. «статус» называет новое расписание.
- **`getapro-bid-send` 0.2.0.** Вилка уходит так, как её ставит сама форма: `IsMoreDetailsRequired=true`
  («Nepieciešams vairāk informācijas») и `CostFrom`/`CostTo`; `Cost` = нижний край.

## 3.21.0 — GetaPro: заказы на продукт, корректура и расписание по часам (2026-11-03)

- **`lead-triage` 0.2.0.** Заказ на целый продукт (мобильное приложение, сайт, магазин, портал, админка) — keep,
  каким бы большим он ни был; брать или нет, решает владелец. Повод — заказ 488674 (приложение фитнес-клуба)
  попадал под старое «DROP mobile-only». Корректура и редактура текстов — keep. SMM и ремонт ПК — по-прежнему drop.
- **Расписание по часам.** Периоды `five` (5 мин) и `half` (30 мин); у записи — окно `fromHour`/`toHour`
  (`[from, to)`, через полночь при `from > to`) и зона `tz`. GetaPro по Риге: 08–18 каждые 5 мин,
  07–08 и 18–23 каждые 15 мин, 23–07 каждые 30 мин (решение Romans'а 2026-11-03).

## 3.20.0 — GetaPro в Telegram: предложение с /send и /drop, отправка с сервера, «статус» (2026-10-28)

- **`tg-desk`** — стол владельца в Telegram. Письмо `lead-letter` по заказу GetaPro приходит сообщением: заказ,
  почему подошёл, цена первого шага из письма, само письмо и команды `/send_<id>` · `/send_<id>_<цена>` ·
  `/drop_<id>`. «статус» (любым написанием) отвечает: когда последний раз были новые заказы, сколько сегодня, что
  ждёт решения, что отправлено. Слушает только `ownerChatId`; чужой чат — тишина на записи. Команды, а не
  inline-кнопки: ссылка `/send_486562` нажимается в любом клиенте и не требует callback-обвязки в шлюзе.
- **`getapro-bid-send`** — единственная клетка, говорящая на площадке от имени исполнителя: GET вида заявки →
  токен формы → POST `/bid/create` (302 → `posted=True`) → номер отклика из ответа площадки. Сессия —
  `GETAPRO_COOKIE` в env. Уже поданный отклик, мёртвая сессия, цена вне 1…99999, письмо длиннее 2000 — ответ
  `ok: false` с причиной, без POST. Повторное нажатие на этой машине до площадки не доходит. Решение Romans'а
  2026-10-28: отправка только с сервера и только по его нажатию; автоотправки нет.
- `lead-letter` кладёт в решение голое `letter` и `source` — столу не нужно выковыривать письмо из `detail`.

## 3.19.0 — GetaPro: листинг сайта вместо письма (2026-10-28)

- **`getapro-collect` 0.2.0 читает сайт.** Вывод 2026-09-10 «карточки рисует скрипт» был ошибкой: листинг
  `/job/index/<slug>` отдаётся сервером, десять карточек в HTML, ссылка на заказ спрятана base64 в `data-href`.
  Письмо больше не нужно, а с ним и пароль ящика, которого так и не дали. Шаги как у ss.lv:
  fetch → pick → enrich → commit; свой тик `task.leads.getapro_scan_due` раз в 15 минут (`quarter`);
  категории 13 (IT) и 16 (дизайн). Закрытые заказы (бейдж не `Approved`) не считаются новыми. Бюджет
  заказчика с карточки едет дальше как `price`. Листинг, который ответил и не дал ни одной карточки, —
  `P1-GETAPRO-PARSE-EMPTY` и «нужен человек», а не «новых нет». Шесть тестов на настоящих страницах 2026-10-28.
- Почтовый разбор (`mail.ts`, `parse-step.ts`) убран; `feeds` у `mail-gateway` остаются как механизм.

## 3.18.0 — петля ревизии, фазы 1–3: текст владельца → требования его словами → аудит клеток → предложения под визу (2026-09-10)

Цель Romans'а: «админ нажимает в дашборде edit revision и описывает программу, которую хочет; агент сверяет,
все ли клетки работают правильно, какие изменить и какие выковать; после подтверждения проект вносит
изменения в себя». Его условие — «если будет аудит, то всё ок». Это первая половина петли (план целиком —
`stem-cell-revision-loop` в вики): ничего в организме не меняется без визы, а сама виза — прежняя.

- **`revision-page`** (вкладка «Ревизия»): textarea с текстом программы и кнопка «Сохранить ревизию» —
  `emit`-маршрут `task.revision.submitted`, та же дверь и тот же токен, что у остальных действий. Витрина
  помнит присланное: манифест, аудит, решения по предложениям (`revision:<v>:<n>`); ссылки на `cell-page`
  для клеток-доказательств.
- **`revision-manifest`**: brief(code) → atomise(ai) → verify(code). Текст сохраняется **как написан**, новой
  версией (append, не merge), **после редакции секретов по форме** (`[REDACTED:OPENAI_KEY]`, bot-токены,
  `password: …`, приватные ключи, JWT, длинный hex) — до диска и до модели. Требования R01…Rnn с **дословной
  цитатой владельца**; строка, чьей цитаты нет в тексте, не строка; неявные — `R0Ni`, статус «вопрос».
  Снять требование может только владелец правкой текста — клетка ничего не выбрасывает сама.
- **`revision-audit`**: gather(code: реальный геном через `loadManifest`, включённость по четырём слоям
  конфига, **счётчики** исходов прогонов из `runs/<cell>`, расписание) → judge(ai: covered / partial /
  missing по строкам + предложения amend / forge / retire) → verify(code: вердикт только о посланных строках
  и существующих клетках; forge — kebab-имя, не занято, есть вход и выход, **не дублирует каталог** — правило
  survey кузнеца до того, как спросят человека; amend/retire — существующие клетки). Каждое предложение —
  `task.human.decision_requested` (approve / skip, срок 7 дней). **Только forge несёт `emitOn`**: approve во
  входящих → `task.cell.build_requested` с контрактом в форме кузнеца — та же виза, что у находок сестры.
  Amend и retire записываются как решения и ждут кузнеца, умеющего править (не в этом релизе). Аудит **не
  будит себя**: потребляет только манифест.
- Границы, записанные в промпт: модель видит манифесты, шаги, эффекты, расписание и **счётчики** прогонов —
  ни одного payload; «делает ли» она ответить может, «делает ли хорошо» — нет, и так и говорит.

Не сделано (фазы 4–6 плана): само-высадка выкованного через стейдж/пакет/land, режим amend у кузнеца,
слепая приёмка против текста.

## 3.18.0 — рельс GetaPro: письмо-уведомление → объявление; почтовый мост различает команду и ленту (2026-09-10)

- **`getapro-collect`** — второй сборщик лидов. У GetaPro нет RSS, листинг рисуется скриптом, а читать
  «подходящие заказы» из-под сессии исполнителя значит ставить на кон аккаунт, на который пишутся письма.
  Источник — письмо-уведомление «Новый заказ: …», которое площадка сама шлёт исполнителю: id заказа живёт
  **только в ссылке** `/job/details/<id>`, полный текст берётся со публичной страницы заказа (один GET).
  Выход — `task.leads.collected` **той же формы**, что у ss.lv-сборщика, поэтому триаж, письмо и «Заявки»
  не изменились. Одно письмо = один прогон; дубликат, чужая лента или не-уведомление кончаются тишиной
  (`when` на последнем шаге). Разобрано на настоящем письме от 2026-08-10 и настоящей странице заказа.
- **`mail-gateway` различает два рода почты.** `allowedSenders` — почта владельца, команда, уходит как
  `task.comms.mail_message` в task-intake. Новое `feeds: [{from, source}]` — почта машины (лента), уходит
  как **`task.comms.mail_feed`** с сохранёнными ссылками из HTML-части; task-intake этот тип не читает,
  значит, модель не классифицирует уведомления и никто не отвечает на no-reply. Пустой `allowedSenders`
  при непустых `feeds` — законная установка. Два теста.
- **Период `quarter`** (15 минут) у пульса и расписания: окно конкуренции на площадке — первые час-два,
  час опроса слишком медленно, минута — шестьдесят логинов в ящик впустую.
- Замечено: письма GetaPro на исполнителя приходили до 2026-08-10 и лежали не во входящих; уведомления
  включены заново 2026-09-10 — фильтр «не в спам» на стороне почты обязателен.

## 3.17.0 — страница клетки: из чего состоит, что сделала, чего ждёт; Офис спрятан (2026-09-10)

Romans после первого показа: «было бы неплохо увидеть лог прогона у каждой клетки, когда в неё заходишь,
историю прогонов и то, из чего состоит клетка — скиллы, скрипты, промпт агента». И отдельно: «office пока
что везде спрячь».

- **Вид `cell` в слое наблюдения вырос до анатомии.** `cellView` отдаёт, кроме событий журнала: `anatomy` —
  манифест (шаги с исполнителем, `when`, модуль/воркер/вид, **полный промпт** модельных шагов, `record`),
  берёт/отдаёт, эффекты, нужды среды, бюджет, объявления готовности, страницы, **файлы под `steps/`**;
  четыре слоя конфига **слитые и с секретами, скрытыми по ключу** (`•••`), и какие слои участвовали;
  включена ли клетка в этой установке; `runs` — записи прогонов движка (`runs/<cell>/*.md`), разобранные из
  единственного формата `records.ts`. `ObserveDeps` получил `orgRoot`/`instanceRoot`; страница открывается и на
  сломанной установке (секрет в конфиге → «выключена», а не отказ рисовать).
- **Клетка `cell-page`** (витрина, без вкладки): `/cell/cell-page/?cell=<имя>` — «кто это», «из чего состоит»,
  «как настроена», «прогоны», «журнал», «ждёт человека». Обзор ссылается на неё с каждой строки. 4 теста, в
  том числе: промпт на странице есть, значение под секретным ключом — нет.
- **Офис спрятан везде:** картридж `office` поставляется `enabled: false`; шапка картотеки рисует ссылку на него
  только если установка задала `officeUrl`; пример консалтинговой установки выключает его явно.

## 3.17.0 — три письма, три вопроса: ключ эмиссии назывался не так (2026-09-10)

- **`lead-letter` терял письма на шине.** Записи эмиссий несли поле `key`, а слой 2 читает `idempotency_key`;
  без него все эмиссии одного прогона получали один и тот же ключ, выведенный из причины, и шина оставляла
  первую. На сервере это выглядело как «три черновика, одно решение во входящих». Поле переименовано, тест
  «два письма → два конверта» добавлен. Ошибка тихая, потому что тип `LetterOut` объявлял `key?` сам —
  контракт эмиссии живёт в слое 2 (`EmitRequest`), и клетке следовало импортировать его, а не описывать заново.
- Замечено при той же проверке: маршруты консоли, которые что-то делают (`/decide`, `/reply`), закрыты
  на свежей высадке — 403 без токена. На машине с одним владельцем и консолью только на 127.0.0.1 это
  решается `STEM_CELL_CONSOLE_OPEN=1` в окружении установки, так и сделано на прод-box.

## 3.16.0 — картотека пишет, помнит и отчитывается; почтовый орган; словарь — дело установки (2026-09-09)

Второй человек за лето попросил одно и то же — «CRM, техника под капот» — и это консультант, а не рекрутер
([[scott-gould]] в вики). До сегодня картотека умела только читать и рисовать (`crm-gather` → `crm-view`),
а слова у неё были рекрутёрские, зашитые в код. Теперь:

- **Словарь картотеки — конфигурация установки**, не картриджа. `contracts/crm.ts` получил `Assignment`,
  `Candidacy` (форма хранения, а не только виды) и `CrmVocabulary`; `crm-gather` читает `stages ·
  engagementTypes · relationshipLevels · labels` из своего конфига, валидаторы принимают словарь параметром,
  терминальная стадия — **последняя в списке** («Placed» у рекрутера, «Delivered» у консультанта), а не слово.
  `crm-view` рисует подписи из `vocabulary.labels` (по умолчанию — прежние русские). Правило не изменилось:
  **стадия живёт на связке человек × дело**, никогда на человеке. У человека появилось `relationship` —
  уровень отношения с владельцем в его словаре (для Гоулда — его же лестница Acknowledge → … → Enlist).
- **`contact-intake`** — единственный писатель картотеки. brief(code: словарь + что уже есть в книге) →
  interpret(ai: одна фраза → JSON-заявка) → record(code: сопоставить по почте, потом по имени; проверить каждое
  поле по словарю; писать атомарно). Заявка со стадией не из словаря **отклоняется целиком** со списком, не
  округляется. Не понял — один вопрос владельцу, ничего не записано. Картридж без `dataDir` отказывается
  работать до вызова модели. 11 тестов.
- **`pipeline-tracker`** — «кто завис»: просроченные обещания и next action, застрявшие дела, замолчавшие
  люди, ближайшая неделя. Ноль модели: сравнение дат с порогами установки. Утренний тик — владельцу в чат или
  письмом (пустое утро молчит), каждое просроченное обещание — **решение** во входящих (done / snooze / drop,
  спрашивается один раз, не каждое утро). Вопрос «kto zavis?» — ответ тому, кто спросил, тем каналом.
- **`weekly-digest`** — раз в неделю: цифры и списки считает код, прозу пишет модель, проверяет код (числа
  заголовка на месте как цифры, все упомянутые имена — из книги, не заглушка), файл на диск, потом в канал.
  Пустая неделя не стоит ни токена (`when`).
- **`contacts-import`** — CSV (экспорт LinkedIn с его тремя строками примечаний, Google Contacts, любой с
  именем) → карточки, один раз. Сопоставление по почте, потом по имени; **существующее поле не
  перезаписывается**; `Connected On` становится датой последнего контакта, чтобы «замолчавшие» считались с
  первого дня. Файл только из папки импорта — путь наружу отклоняется непрочитанным.
- **`mail-gateway`** — почтовый орган на stdlib Python (`imaplib`/`smtplib`/`email`), ноль зависимостей.
  Читает **только адреса из `allowedSenders`** — чужое письмо не открывается дальше From (иначе любой, кто
  напишет на ящик, пишет в книгу). Fixture-режим: письма из JSON, отправка в `outbox.jsonl`; тот же протокол
  воркера. Microsoft 365 требует OAuth — этот рельс его не делает, и это записано в шапке клетки.
- **`task-intake`** получил третий вход (`task.comms.mail_message`) и два намерения — `crm_record` →
  contact-intake, `crm_query` → pipeline-tracker; заметка едет **целиком** (доорганизатор не трактует), отвечает
  та клетка, которая сделала работу — иначе «принято» и «записано» были бы обещанием и фактом.
- Расписание: `task.crm.review_due` ежедневно 08:00 · `task.crm.week_due` еженедельно 07:00 ·
  `task.comms.mail_poll_due` раз в час. Пример конфигурации консалтинговой установки —
  `config/examples/consulting/`.

Что этот релиз **не** делает: не отмечает обещание выполненным по решению «done» из входящих (это заметка
в contact-intake, написать её пока должен человек); не читает Microsoft 365; не переводит вкладки
`human-inbox`/`dashboard` на EN.

## 3.15.0 — «Заявки»: список объявлений, что по ним написано и что решено (2026-09-09)

Romans после первой высадки: «не вижу страницы, которая покажет список полученных объявлений для
рассмотрения и decision по ним». Обзор считал клетки, входящие показывали открытые вопросы — самих
объявлений и следа за каждым не видел никто.

- **Вид `leads`** в слое наблюдения (`cell/src/observe.ts`): каждое объявление, которое судил `lead-triage`,
  с письмом от `lead-letter`. Строится из **записей шагов движка** (`record = "output"`) — их пишет один код
  одной формой, поэтому вид читает их так же законно, как журнал, и не лезет в файлы чужой клетки. Поздняя
  запись о том же объявлении побеждает: пересуженное показывает новый вердикт.
- **Клетка `lead-log`** (витрина, вкладка «Заявки»): таблица «когда · объявление · вердикт · письмо ·
  решение», фильтр `?fit=keep|drop`, счётчики всегда по всему журналу. Решения приходят **с шины**
  (`task.human.decided` от human-inbox) и хранятся в своей памяти витрины — как crm-view хранит присланное
  crm-gather; `decisions.json` входящих она не открывает.
- Рельсы стали говорить в записях чуть больше: триаж отдаёт `sent` (чтобы отброшенное было названо),
  письмо кладёт текст в `drafted[]` и объявляет `record = "output"`.
- `ObserveDeps.recordsRoot` — движок называет наблюдателю, где лежат записи; шесть тестов на клетку.

## 3.14.0 — обзор показывает только то, что включено в этой установке (2026-09-09)

- Страница «Обзор» брала список клеток из реестра картриджей и показывала 21 клетку там, где 9 выключены
  конфигом установки. Теперь вид `organism` спрашивает у движка `isEnabled(cell)` — тот же слоёный конфиг,
  с которым клетка загружается, поэтому страница не может разойтись с воротами загрузки. Выключенные
  **считаются, не перечисляются**: `totals.disabled`, одна серая строка в заголовке. Замечание Romans'а
  после первой высадки на общий сервер: «дашборд не должен показывать объекты, которые не установлены».
- То же поле получил «Офис» — он строит свою картину из того же вида.

## 3.13.0 — модель через Codex CLI и высадка на общий сервер (2026-09-08)

**Нумерация.** Первая цифра версии — поколение кода (v3 = папка `stem-cell-v3`, ветка `v3`), решение
Romans'а 2026-09-09. Релизы 4.0.0–4.3.0 ниже были выпущены с нарушением этого правила и **остаются в истории
под своими номерами** — под ними стоят подписанные пакеты и записи высадок (`landings.jsonl` на test1), и
переписывать это задним числом значило бы, что журнал врёт. Нумерация продолжается с 3.13.0 после 3.12.0;
смена поколения на «4» произойдёт только когда появится `stem-cell-v4`. Пакет 4.4.0, высаженный на сервер
2026-09-08, содержательно равен этому релизу и заменён им.


- **`CodexCliModel`** (`medium/src/model-codex.ts`) — второй адаптер того же порта модели: локальный
  `codex exec --json` от OpenAI, залогиненный подпиской ChatGPT. Выбирается именем программы в
  `STEM_CELL_MODEL_CMD` (`codex` или путь, оканчивающийся на `/codex`); клетки разницы не видят.
  Две вещи записаны честно, а не спрятаны: цена вызова всегда 0 (подписка не считает доллары, CLI отдаёт
  токены — они сохраняются в результате), поэтому кошелёк на этом порту не сработает никогда — потолок
  здесь окно тарифа самого CLI; и логин между машинами не переносится (refresh-токен одноразовый — замерено
  сообщением «refresh token was already used»), на каждой машине владелец логинится сам.
- Вердикт вызова — по **событиям**, не по коду выхода: `{"type":"error"}` при выходе 0 (протухший логин) —
  это отказ, а не пустой ответ. Семь тестов на подставном `spawn`.
- Замер формата: `thread.started · turn.started · item.completed{agent_message} · turn.completed{usage}`,
  финальный текст надёжнее брать из файла `-o`.

## 4.3.0 — демо заработало, и три вещи пришлось измерить, а не выбрать (2026-08-20)

- **`ctx.spent`** — движок сообщает шагу, сколько стоил прогон к этому моменту. Проверяющий шаг часто
  хочет ПОКАЗАТЬ число, а до сих пор мог честно ответить только «ноль»: цифра была у движка, и шагу
  негде было её взять. Именно даётся, а не считается на месте — шаг, складывающий свои же расходы, может
  разойтись с кошельком.
- **Потолок демо поднят с 0,05 до 0,15 по замеру.** Первый живой прогон стоил 0,0642 и был отклонён
  потолком в пять центов: потолок ниже пола — это не защита, а выключенная клетка. Локальный вызов стоит
  ~0,03 даже за два слова, потому что платит за построение своего кэша. От разорения защищает дневной
  кошелёк и квота привратника, а не потолок прогона.
- **Демо-клетка не рисует снимок при старте:** рисовать нечего, пока никто ничего не прислал, а попытка
  означала бы вызов модели на пустом входе. Первая же загрузка страницы это показала.

И одна вещь, которая не в коде, а в запуске: фоновая консоль не наследует пользовательский PATH, поэтому
`STEM_CELL_MODEL_CMD=claude` превращался в «spawn claude ENOENT», хотя в терминале всё работало. Имя
программы — факт окружения, и в скрипте запуска теперь стоит полный путь.


## 4.2.0 — демо, которое можно показать незнакомцу (2026-08-20)

Три части и одна граница между ними: страница ничего не знает про токен, привратник держит токен и считает
квоты, клетка делает работу и рисует свой экран.

- **`genome/triage-lite/`** — отдельный картридж вместо публичного показа внутреннего: у `ticket-triage`
  потолок 1,5 доллара за прогон и доступ к каталогу с кодом, и оба свойства правильные внутри и
  недопустимые снаружи. Здесь: дешёвая модель, потолок пять центов, никакого каталога, тот же
  детерминированный проверяющий шаг. В посылке приезжает **выключенным**.
- **`demo/broker.mjs`** — привратник: квота на адрес и на сутки, обрезка длины, рубильник одной
  переменной. Он существует потому, что у организма модель доступа «один хозяин», а интернету нужна
  квота на посетителя — и это факт развёртывания, той же природы, что порт.
- **`demo/site/index.html`** — страница в согласованном стиле: обвязка своя, а карточка результата
  нарисована палитрой продукта, и под ней сказано прямо, что это его собственный экран.

Что демо показывает нарочно: отказ проверки — не сбой, а суть. И если в присланном тексте была попытка
покомандовать, она пересказывается отдельной строкой, а не выполняется.

Ни одной клетки с внешними действиями в этом развёртывании нет: незнакомец не может заставить организм
отправить письмо или что-то записать — не потому что мы аккуратные, а потому что таких клеток здесь нет.


## 4.1.0 — документация, которую можно читать (2026-08-20)

- **`docs/STATUS.md` переписан**: 409 строк стали 77 и отвечают на три вопроса — что работает, чего нет,
  что дальше. Ничего не потеряно: прежний текст целиком, слово в слово, лежит в **`docs/HISTORY.md`** под
  заголовком «что каждая поломка нам объяснила». Там причины; в STATUS — состояние.
- **`CLAUDE.md` переписан** простым языком: те же десять правил, без жаргона, плюс два новых, появившихся
  на этой неделе (шаг с моделью не может быть последним; пакет работника обязан иметь `typecheck` и `test`).
- **`docs/PLAIN.md` дополнен девятью правилами устройства** — тем же, что в `LAYERS.md`, человеческими
  словами. Сам `LAYERS.md` намеренно не тронут: он несёт обоснования, а обоснования дороже формулировок.

Правило, по которому это делалось: если в доке встречается слово, которое надо объяснять, — это дефект
доки, а не читателя.


## 4.0.0 — a release is its content, and three habits became rules (2026-08-20)

Major because the layout on a target changes: a release directory is now `<version>+<signature>`.

**A release is its content.** Landing the same version twice with different content used to mean one
directory that meant two things — and three separate mechanisms existed to work around it: staging beside
the live release, a "same version, different content" refusal, and a version comparison inside the pin.
All three are gone. A directory named after the content it holds cannot be overwritten by different
content, so a refused landing costs a directory nobody was using, and the pin simply names the directory
it describes.

**`record = "output"`.** A step's conclusion is kept on disk by the engine when the manifest asks for it.
`lead-triage` was writing that file by hand — it worked, and it was the wrong place: what a step concluded
is the engine's business, not a cartridge's, and the next author would have had to remember it.

**An ai step may not be the last word.** A manifest whose final step is `ai` while the cell publishes now
refuses to parse. Both existing cells already followed a model with a deterministic check; that was the
habit of two authors rather than a rule, and a forged cartridge without one would have published whatever
the model said. The check caught a test fixture of our own on the first run, which is the right direction
for that to happen in.

**The forge cannot produce an uncheckable cartridge.** `cell-smith` now requires `tsconfig.json` and a
`typecheck` script alongside the tests. The day the genome layer got a typecheck it turned up 31 errors
across ten cells; a forge that can add an unchecked cartridge reintroduces that one folder at a time.


## 3.12.0 — nothing falls on the floor, and the store can hold an inconvenient truth (2026-08-19)

- **A batch that does not fit is said out loud.** The first live run took 21 listings, judged 8 and put 13
  where only the recorded envelopes still held them. The cap now judges what fits and ends the run with a
  question naming what was left; the judged part still travels, so the run is not wasted.
  The first attempt at this re-announced the remainder to the same cell — and layer 2 refused, correctly:
  **a cell never feeds itself its own output**, because that is how a loop is born. The refusal was right
  and the design was wrong, which is the useful direction for that to happen in.
- **`alreadyAnswered` — what the organism cannot know and the machine can.** A listing this instance had
  never announced was, in the real world, an application sent two weeks earlier; one more scan and a second
  letter would have gone to the same company. The dedupe store answers "did we announce it"; only a
  deployment can answer "did we already write to them".
- **A decision keeps what was decided and gains what actually happened.** Three letters were decided "drop"
  and one went out anyway. `decide` still refuses to re-decide — downstream must be able to trust a settled
  answer — so a correction is a separate act: `chose` stays, `didInstead` appears beside it, and the page
  shows both. The gap between them is the interesting part: it is where a process is wrong, or where
  somebody changed their mind and nobody wrote it down.


## 3.11.0 — the landing finishes the job, and the tools get a typecheck (2026-08-19)

Four hygiene items, and one of them turned out not to be hygiene at all.

- **A landing now restarts what was already running.** `current` had pointed at a new release for three
  days while the console people actually used still ran the old one: the switch is atomic for anything
  started after it and invisible to everything already alive. Supervision stays the deployment's, so the
  landing runs the machine's OWN hook — `<target>/state/reload` or `$STEM_CELL_RELOAD_CMD` — and when
  there is none it PRINTS the gap instead of passing over it.
- **Old releases are cleaned after a successful switch:** the live one and the rollback target stay, the
  rest go, including staged and retired leftovers. One small instance had grown 258 MB of code nobody
  could run.
- **`stem-cell inbox` shows decisions,** not only stuck runs. The terminal said "nothing is waiting" while
  the page showed five — two different kinds of waiting, and the command knew about one.
- **The operator's tools were the last layer nobody typechecked, and two commands were simply broken:**
  `stem-cell cost` threw on `policy.codability` and `stem-cell codes` on `opts.confirmAfter`, both because
  they were called with one argument instead of two. `tsconfig.scripts.json` covers `scripts/` and
  `harness/`, `npm run typecheck` runs it, and the same class cannot come back.

That last one is the point worth keeping: this is the second layer found rotting the day it got a
typecheck (the genome was the first, 3.6.0). What is not checked is not "probably fine" — it is unknown.


## 3.10.1 — документация простыми словами (2026-08-19)

Romans: «хватит использовать непонятные слова». Справедливо — доки писались языком, который приятно
читать автору и который надо расшифровывать всем остальным.

- **`docs/PLAIN.md`** — устройство целиком без жаргона: что это, три уровня и зачем их три, как работники
  общаются, почему этому можно верить, почему со временем дешевеет, как это попадает на машину. В конце —
  словарь: моё слово → человеческое, тридцать строк, от «среды» до «флажка «уже сообщала»».
- **`README.md`** переписан заново на том же языке и отправляет читателя сначала в PLAIN.md, а уже потом
  в LAYERS.md — «то же самое инженерным языком».

`docs/LAYERS.md`, `CLAUDE.md` и `docs/STATUS.md` намеренно не тронуты: они несут обоснования решений, и
переписывать их наспех значит потерять причины. Следующим шагом — по одному, после того как стиль PLAIN.md
подтверждён.

Правило на будущее: если в доке встречается слово, которое надо объяснять, — это дефект доки, а не
читателя.


## 3.10.0 — a cell's job ends at its own event (2026-08-19)

Romans, stated as a rule for every cell: **a cell produces its artifacts and announces its event; nothing
beyond that is its concern.** Who listens, and whether anybody brings it work, is the organism's business.

So the nurse stops turning "this cell waits for a type nobody announces" into a verdict. A cell nobody
feeds is not broken — it is **idle**, and idle is a legitimate state that needs no person's signature. The
symmetric case had been settled the same way on 2026-08-02 (announcing a type nobody consumes is normal);
both directions now read alike.

What was removed: `task.ops.wiring_broken` from the nurse's `produces[]`, the verdict, the latch and the
decision with an owner and a deadline. What stayed: `danglingConsumes` as a computed FACT, printed by
`npm run graph` (now as a line, not a warning) and carried in the organism view. A latch written by an
older release clears itself once, so an upgraded instance stops repeating a question nobody asks any more.

What this costs, said plainly: the self-healing loop loses its automatic head. Nothing now *proposes*
forging a missing sender on its own. A person can still ask — `human-inbox` still produces
`task.cell.build_requested` when somebody chooses it — and that was always the only path that mattered,
since a finding could never reach the forge without a signature anyway.


## 3.9.1 — tolerance about format, strictness about content (2026-08-19)

A real draft was thrown away because the model pretty-printed its JSON across several lines and added a
sentence of commentary. The verifier called it unparseable, which read like a fabrication check firing —
and it was not one. `lead-letter` now extracts JSON objects by balancing braces wherever they sit in the
answer, and still refuses, unchanged, an id nobody sent or a technology nobody authorised.

The line is worth stating once: a verifier that is strict about FORMAT trains a person to fight the tool;
one that is strict about CONTENT is the reason to keep it.


## 3.9.0 — a house style is a deployment fact too (2026-08-19)

`lead-letter` letters now carry the instance owner's own rules: `config.styleRules[]`, rendered into the
prompt above every rule the cartridge itself states, and told to win where they conflict. Empty is
legitimate — then only the cartridge's rules apply.

Why it is a config and not a better prompt: a voice is as personal as a name. What a letter never mentions,
how it prices, whether it volunteers a gap — those are decisions of whoever signs the letter, they change
with a person's situation rather than with a release, and re-typing them into every request is how one gets
forgotten. Same reasoning as `applicant` and `facts` in 3.8.0: the cartridge asks, the deployment answers.

The verifier is unchanged and still decides what may be CLAIMED: a technology absent from the facts and
from the listing is refused whatever any style rule says. A rule can silence a sentence; it cannot license
a fabrication.


## 3.8.0 — a cartridge carries no person (2026-08-19)

Romans: put the cells in the common catalogue, but anonymise them there. The rule that falls out is
stronger than a tidy-up, and it belongs in the idea of a cell: **a cartridge is about a job, never about a
person.** Anything true of a human being — a name, a biography, a rate floor, whose desk a decision lands
on — is a fact about the MACHINE, and it moves to the deployment's own config.

What shipped inside signed packages until today: an applicant's full name, seven biographical facts, a
personal technology list, a rate floor, and `defaultOwner: "<a real name>"` in human-inbox. Every copy of
that package carried one person's CV, and a fact that changes with a job lived in a file that changes with
a release.

Now:
- `lead-letter` ships `applicant: ""`, `facts: []`, `stack: []` and **refuses to write** until a deployment
  says who it writes for — a refusal rather than a default, because a letter signed by nobody whose only
  permitted claims are an empty list is not a draft, it is a fabrication waiting to be caught.
- `lead-triage` ships `floorEurPerHour: 0`, which the prompt reads as "this deployment has not set a bar",
  and then pay is never a reason to drop. A cartridge does not carry anybody's price.
- `human-inbox` ships `defaultOwner: ""`; layer 2's existing fallback shows an unowned decision as
  "unassigned" — visibly wrong, rather than quietly addressed to somebody who does not work here.
- Not one cartridge names a person any more, in code or in comment. The decisions stay recorded; the person
  who took them does not travel with the package.

The tests carry a fictional applicant, which is the same rule applied to the suite: no copy of this
repository holds a real biography.


## 3.7.1 — a skipped step is not a failed one (2026-08-18)

`stem-cell time` counted every non-ok status as "not-ok", so the first live scan after 3.7.0 reported two
faults where there were none: `enrich` and `commit` had nothing to do and said so. Skipped is now its own
column — the report was making the same mistake the status field was introduced to prevent.


## 3.7.0 — a precondition is a declaration, not a habit (2026-08-18)

Romans, on the gates of 3.6.0: they should hold **by physics and inside the idea of a cell**, not as
crutches. The first one moves.

`[[steps]] when = "<path> <op> <number>"`. The engine evaluates it against live state before an executor is
reached, so a step with nothing to do is never called — the cost is **unreachable**, not avoided. Before
this, "do not pay a model to judge an empty page" was a line every cartridge author had to remember, and
the day one forgot the bill arrived quietly while the organism looked busy. Two cells were carrying that
hand-written check; both now declare it and the code is gone.

The grammar is deliberately tiny — a path, a comparison, a number — because a condition language is a
program, and a program in a manifest is the plumbing coming back. A path ending at an array or a string
compares its LENGTH, and anything absent is 0, so "no key" and "empty list" answer the same question the
same way. A condition outside the grammar stops the manifest from parsing: a precondition nobody can read
would be silently true, which is worse than none.

Two consequences fell out, and both are now the rule:
- **`skipped` is its own status.** Calling it "ok" would let a cost or stability report count work that
  never happened.
- **A cell's conclusion is its LAST step.** If that step was skipped, the cell emits nothing. The first
  attempt published "the last step that actually ran", which put an intermediate shape under the cell's
  produced type — a confident envelope carrying the wrong thing. Silence is the only answer that cannot lie.


## 3.6.0 — the four gates the last release should have had (2026-08-18)

3.5.0 was landed and run, and four defects surfaced that `npm run check` had reported clean. None was a
mistake of attention; each was a missing gate, so this release is the gates rather than the fixes.

- **The genome layer is typechecked.** `tsconfig.genome.json` covers `genome/**` and `contracts/**`, and
  `npm run typecheck` now runs it. It found **31 errors across ten cells** that had been invisible: sixteen
  of them were one mistake in a TYPE, not in the cells — `StepResult` required `output` even when a step
  returned `needsHuman`, which made the honest form a type error, so ten cells wrote it anyway. A contract
  that makes the correct thing invalid will be violated quietly and everywhere; `StepResult` is a union now.
  The rest were real: optional fields written as explicit `undefined` under `exactOptionalPropertyTypes`,
  a skip reason typed as `unknown` on its way to the journal, and two tests asserting on `serve.port` —
  a field removed in 3.x, so the assertion had been passing against nothing.
- **A refused landing costs nothing.** Re-landing the same version with changed content used to overwrite
  the LIVE release in place, fail health, and leave that release dirty against its own pin — which then
  blocked every later landing, with `rm` as the only recovery. A same-version landing is staged beside the
  live one now (`<version>.incoming`), takes its place only after health passes, and is deleted if it does not.
- **A version means one thing.** Landing a version this target has already accepted, with a different
  signature, is refused by name — instead of surfacing three steps later as unreadable pin drift.
- **A step's judgement is evidence, not a side effect of an envelope.** `lead-triage` writes its verdicts to
  disk on every run; before, keeping nothing meant emitting nothing, and the reasoning vanished with the
  envelope that was never sent — exactly the run a person wants to inspect.


## 3.5.0 — the lead rails, and a model that is not an API key (2026-08-18)

**Three cells, one chain:** `sslv-it-collect → lead-triage → lead-letter → human-inbox`. It watches ss.lv's
IT vacancies, judges each new listing against one written rule set, drafts the reply, and puts a decision
in front of a person. It never sends anything: no cartridge in the chain declares `external.send`.

**What the feed actually serves, and what it cost to find out.** ss.lv publishes real RSS per subcategory
(measured: 21 live IT listings across four), but its `<description>` often carries only labels —
«Kompānija / Darba dienas / Darba laiks» — while the advert's text sits in a title truncated at ~125
characters. A body field that is present, well-formed and empty of meaning passes every check, so the
collector states the KIND of body it got and reads the advert's own page when the feed withheld it. That
forced the step order, and the order is a measurement rather than a preference: dedupe before fetching
pages (or the same adverts are re-fetched forever) and commit the seen-store after (or a failed page loses
a listing already marked as announced).

**A model without an API key.** `medium/src/model-cli.ts` is a ModelPort that spawns a local agent CLI in
print mode; the deployment turns it on with `STEM_CELL_MODEL_CMD=claude`, and the default stays the
refusing port, because a command that can quietly spend money is a command someone runs twice. Measured on
this workstation: ~$0.034 for a two-word answer, because a fresh call pays to build its own prompt cache.
Two consequences are now written into the cells: a step judges twenty listings in ONE call, and a per-run
cap below the floor is not a safety feature but a step that can never run.

**`stem-cell time`** — the twin of `cost`. Both are projections of the same journal, so neither can flatter
us: `cost` asks which step has earned crystallization, `time` asks where the seconds go, with the median,
p90 and worst side by side because an average hides the one run in twenty that takes a minute.

**Three defects found by writing the checks, and one found by running them:**
- the invention check first tried to DETECT technology by shape (a capitalised ASCII word) and refused an
  honest Latvian letter for claiming "Redz" and "Str". It recognises from a lexicon now: a false positive
  costs every honest letter, a false negative costs one review.
- an empty result still paid a model: the collector woke triage to judge nothing. `emit: []` — "nothing to
  send" — now stops the chain at the source, which is the mechanism layer 2 already had.
- **17 of 18 genome packages had no `typecheck` script at all**, so `npm run check` reported a clean
  typecheck while never looking at the layer that changes most; `ticket-triage/steps/verify.ts` has three
  real type errors to this day.
- and, found only by running the chain: when triage kept NOTHING, its verdicts vanished with the envelope
  that was never sent — the exact case a person wants to inspect. The judgement is written to disk on
  every run now.


## 3.4.0 — 2026-08-03

Two lease bugs, five thresholds out of the engine, five cells cut, and the loop that closes through a person.

### Two ways a message could be answered twice

**The fence.** `complete()` and `fail()` now take the `attempts` the claim was handed, and settle only if the
store still holds that claim. Without it: copy A claims a message, goes slow, its lease expires, B reclaims and
starts working, A finishes and marks it done, B finishes and marks it done again — one message, two workers, and
the store agreed with both. A reclaim moves the fence, so A's number no longer matches, its UPDATE touches
nothing, and it is TOLD. `deliver()` settles BEFORE it emits, so a stale claim announces nothing.

**The clock.** Every deadline in layer 1 is a wall-clock instant, and a wall clock is not monotonic. One NTP
step backwards and nothing expires: the copy holding a message died, but its lease now runs an hour longer than
it was written for, and no other copy may touch the work. The organism does not crash — it goes quiet, which is
worse to diagnose. The budget ledger had the same shape of bug: holds stopped expiring, so money stayed promised
to a dead process and `authorize()` refused calls the organism could afford.

`clock-watermark.ts` remembers the furthest-forward instant a store has seen, and when `now` comes back below
it, shifts the still-future deadlines down by the same amount. A lease with 30 s left keeps 30 s left. A FORWARD
jump needs no repair — deadlines arrive early, leases are reclaimed sooner than intended, and the fence above is
what makes that safe. Not a monotonic clock: these deadlines are compared across processes through a shared
SQLite file, and a monotonic clock is per-process.

### Schema versioning, with the rail that a rollback needs

`out/` is linked into every release, so two releases with different ideas about the shape of `messages` will
meet over one file. `PRAGMA user_version` plus a ladder, one step per transaction. Older code **refuses** to
open a store newer than its ladder rather than reading a dropped column as NULL — a refusal surfaces now, a
corruption surfaces in data, days later, far from its cause.

Which means stepping DOWN has to happen before the symlink flips, run by the newer release — the only code that
knows what its own migration did, and still on disk at that moment. `land.ts`'s rollback asks the release it is
going back TO what schema it reads (`scripts/schema.ts --wanted`) and has the release it is coming FROM step
down to exactly that. Best-effort by design: a schema that cannot step down must not stop a bad release from
being unswitched, but it must be SAID.

### Closed by default

The console's acting routes were open when no token was set — `if (wantsPost && o.actionToken)` reads as "lock
them when a token exists" and means "serve them to anyone on loopback when it does not". That is the shipped
state of every fresh landing, and the exact inversion of invariant 10. No token now means 403 on `emit` and
`invoke`, naming the variable that fixes it; a one-owner workstation opens them by SAYING so
(`STEM_CELL_CONSOLE_OPEN=1`). `/_health` reports `actions: token|open|closed`.

### The engine stopped holding opinions

Five numbers lived inside layer 2 as harmless-looking `?? n`: `window = 10`, `minRuns = 3`, `stableAt = 1`,
`confirmAfter = 2`, `INBOX_WINDOW_DAYS = 90`. Each is a business decision — how much evidence earns a promotion,
how many divergences make a fault, how long a page keeps chasing a person — and a deployment that disagreed had
to edit our code. They are `Policy` now (`config/organism.json` → `policy`), read once at boot, and **required
parameters** rather than optional ones: an optional threshold with a default is the same hard-coded number in a
parameter's clothes.

`cell/src/maturation.ts` left the engine entirely. "A clean window of ten, and the saving must beat the build
cost over three months" is the nurse's opinion about an investment, so it is `genome/nurse/steps/maturation.ts`,
with its thresholds in her config. It takes DATA, not a journal — a cell may not reach for a port (invariant 7)
— so layer 2 measures the shadow window into the `organism` observation and the nurse judges it. Measuring and
deciding are different jobs and they finally live in different layers.

That exposed a tightening: the nurse used to call a step `codable` on STABILITY alone, which says the step keeps
giving the same answer, not that anybody's code reproduced it. With a `promotionWindow` configured, only a clean
shadow window earns the word; without one she falls back to stability and the advisory says so in as many words.

What did NOT move: the closed catalogue of observation views. A threshold is an opinion about someone else's
business; that list is a statement of what layer 2 has implemented. It also stopped being two hand-kept copies.

### Metrics, and a copy that stopped working

`/_metrics` on both doors, Prometheus text, computed from the ports the console already reads: backlog and dead
letters per cell, runs in the last hour against the cell's own ceiling, work waiting on a person, the last
journal timestamp, and the budget as limit / spent / **remaining** — anabiosis is what remaining reaching zero
means, and a graph of spending does not say when that is. Deliberately not OTLP: a dependency, an exporter and a
collector, against a shipping story of one signed tarball with no network at landing.

Three ways a copy stops working, and only the first was covered:

| it | systemd sees | what catches it |
|---|---|---|
| crashed | the unit failed | `Restart=always` |
| exited 0 | the unit succeeded, and stays stopped | `Restart=always` — this is why it is no longer `on-failure` |
| hung | a healthy running process | the heartbeat + `stem-cell supervise` |

The heartbeat is written from INSIDE the work loop, never from a timer: a timer would go on insisting the copy
was fine while the loop was wedged. `supervise` separates **gone** (the pid is not there — `--restart` brings it
back) from **silent** (running and not beating — restarting would give you two of it, and the first still holds
its lease, so that one goes to a person).

### R8 and R9, and five cells

**R8 · two kinds of cell.** A **worker** moves the world and state in its hand is a smell — kill it now and
another copy must finish the job. A **storefront** draws a screen and state in its hand is what a screen IS.
One cell being both is a cut waiting to be made. Four were made:

- `code-graph` → **`code-graph-query`**: every `/query` re-parsed a 6 MB graph to rebuild an overview the answer
  never used, and every question re-rendered a map nobody asked to see.
- `day-brief` → **`day-collect`**: a Google outage burned the retry budget of a step that had not run, and a
  model failure re-fetched the mailbox — a second egress of somebody's private mail for a step that had already
  succeeded. The rail declares **no effect at all** now.
- `crm-view` → **`crm-gather`**: every page reload re-read every card on disk; `max_age_ms` was a plaster.
- `human-inbox` grew a **store of hanging decisions**, each with an owner and a deadline.

`office` was asked and **left whole**: 548 lines of pixel art, 96 literal `px()` calls, `renderOffice()` takes
no state, and the only data work is forty lines of re-shaping. Size is not the test; two verbs at two speeds is.
The reasoning is in its manifest so the question is not re-opened on a line count.

**R9 · "exactly once" is exactly once WITHIN THE RETENTION WINDOW.** The wire's memory is the spool row;
`spool-janitor` prunes it after 14 days, and a pruned row takes its idempotency key with it. Inside the window a
redelivery is refused for good. Outside it, what protects you is the second half of invariant 5 — the external
marker on the target side. Retention is not a disk setting: it must outlast any plausible redelivery.

### The loop that closes through a person

The nurse now reports a cell waiting for a type nobody announces (`task.ops.wiring_broken`) — computable from
the manifests, and the one unambiguous wiring fault. `human-inbox` turns it into a decision with an owner and a
deadline. A person chooses. **Only the option they signed** becomes `task.cell.build_requested` for `cell-smith`.

That is the organism's only imperative, and only `human-inbox` declares it — so the visa is **structural**:
there is no path from a finding to a forge that skips a person. A missed deadline is announced loudly and
authorises nothing; treating silence as consent is how an automated loop does something nobody agreed to.

Two false positives fell out and were fixed in both places that had them. A scheduled occasion is announced by
`config/schedule.json` and by no cell, so the nurse and `npm run graph` both read the schedule's types as broken
wires — including `task.ops.sweep_due`, the type that wakes her. `graph.ts` went from seven "sits idle forever"
warnings to two, and both of those are real external entry points.

### The fifth suite

`harness/stress` — what happens when the MACHINE misbehaves. The other four doubt the artifact; this one doubts
the box. Five scenarios, all five run for the first time on 2026-08-02, and two of them were WRONG when written:

- `late-copy` used `spawnSync`, so the parent could not overlap with the child, so the message was never
  actually stolen and the scenario passed a race it had made impossible. A concurrency test that cannot fail is
  decoration. It uses real overlapping processes now.
- `poison-budget` crashed on a hand-rolled `{type, payload}` — the runtime parses an A2A task out of the body,
  so that was not a message but a crash in the reader.

Its rules: unjudgeable is never green, what is simulated says so in the report line at the moment of reporting
(`disk-full` cannot fill a real partition without root, and says that every run), and real processes wherever
the claim is about two programs.

### What the clean room found this time

Both findings were in the instruments, and the room caught itself:

- **the artifact shipped the harness's own records.** `cleanroom.sh run` creates `attempts/NNN/run.log`, tees the
  run into it, and packs the tree — so the package carried a hash of a file the same run was still writing, and
  verification refused it as "modified". It was not modified in transit; it was modified by us, a moment after we
  hashed it. Twenty such files were shipping. `pack.ts` excludes the three harness record directories by PATH.
- **a cut cell inherits its parent's environment needs.** `code-graph-query` wants `graphify` and a graph file,
  in a box that has neither, and it was not in the clean room's disable list. The room was right; the list was
  stale. And `accept.sh` still asserted that `task.brief.due` reaches `day-brief` — after the cut it reaches
  `day-collect`, which is the correct half for a clock to wake. A check that asked "did somebody get it" would
  have stayed green through a rewiring, which is the whole thing it exists to catch.

## 3.3.0 — 2026-08-02

Cells are separate processes now, and the open list is empty.

### One process per copy — and copies are for work

`stem-cell cell <name>[:copy]` is one cell in one process. Two copies of a cell are two processes, which is
why `concurrency` is 1 in every manifest: parallelism is mitosis, not threads inside a cell.

**Copy 1 serves the window; the rest only work the queue** (Romans). A page is not throughput, and that one
sentence settles two measured problems: `cellOut` is shared per cell name and the drawing steps write with a
plain `writeFileSync`, so two copies drawing one page could tear the file; and the `max_age_ms` cache lives in
a process, so N copies would mean N caches. It also makes the socket one per CELL rather than per copy, because
only one copy ever listens.

The work half needed nothing new, and that is worth saying plainly: `medium/src/spool.ts` has carried
`PRAGMA busy_timeout` with the comment "several copies of a cell share this file (mitosis)" since v2, and all
three stores are WAL. Two copies pumping one spool handle five messages exactly five times, and a claim a dead
copy never finished comes back when its lease expires. Both are now tests rather than expectations.

### A door that owns nothing

`stem-cell door` proxies `/cell/<name>/…` to `out/sockets/<cell>.sock` — 0600, strictly more private than the
loopback port it replaces — and forwards requests verbatim, so the cell's own handler answers and a page cannot
tell how it was reached. `/_cells` reports what is RUNNING and names what is not, which nothing could answer
before a cell could be a process that died. A socket that exists but refuses is a 502 that says so, because a
generic 500 sends somebody to the wrong log.

`stem-cell console` keeps the everything-in-one-process shape for a workstation. Same addresses, either way.

**No manifest changed for any of this** — which is exactly what taking the ports out bought.

248 tests · mutations 11/11 · clean room 13/13 · playgrounds 4/4.

## 3.2.0 — 2026-08-02

The open items, closed — and the gate among them.

### Recon reads shape, not content (LAYERS R7)

R7 was prose, which is what this whole re-cut is a reaction to. It is a mechanism now: an ai step declares
`shape_only = true`, and **layer 2** replaces every earlier state with its SHAPE at the moment the prompt is
built. A cell cannot be trusted to redact itself — a step that is careful today is one refactor away from not
being — so the filter sits at the one boundary that matters and the cell has no say in it.

Field names survive, because "there is a column called email" is how you plan work. Values do not, and a
NUMBER does not either: 12 is a row count or a salary and the filter cannot tell which. An array becomes a
length and one shape, because a thousand rows have one shape. `approved_values` is R7's own allowlist.

The counts go into the journal — `shapeOnly`, `valuesDropped`, `valuesKept` — so "no client data reached the
model" is auditable rather than believed. `cell-smith` has it on, which is what turns forging on somebody
else's machine into a switch that can be considered instead of a rule on paper.

### The pin can see a file that appeared

It walked only the files it had listed, so anything written after the landing was invisible to it. Measured
first, then fixed. An appearance is not automatically wrong — a cell forged here is legitimate — so
provenance decides: a local forge records `out/forged.json`, path → signature by the **instance's** key,
never ours, because signing somebody else's work with our key is a lie about where it came from (R6).
Vouched-for files are reported; unvouched ones are drift with a name.

It found something on its first run in the clean room: the pin was taken from the manifest's file list, and
`npm install` writes a `package-lock.json` into the release — so a legitimate install artifact looked like a
smuggled script. The pin is taken from the tree now. Verification is the manifest's job and happens before
anything is installed; the pin's job is what changed afterwards.

### Offline vendoring

A closed contour is the normal case for these clients: the machine holds their data precisely because it does
not talk to the internet, and every landing so far quietly needed a registry. `npm run vendor` fills
`vendor/npm-cache`; `--check` proves it with an install under `--offline`, which forbids npm from touching the
network, so a missing package fails the check instead of the client's first landing. Opt-in on purpose:
286 KB becomes 15 MB, and a cache is built for one platform.

### A lock on the routes that act — not SSO, and not RBAC

The door binds 127.0.0.1, so on a one-owner workstation there is nobody to keep out. On a client's server
every local user and service can reach loopback, so `STEM_CELL_CONSOLE_TOKEN` (in the environment, because a
token in a config file breaks invariant 8) makes `emit` and `invoke` require it while the read-only pages stay
open. `/_health` says whether they are locked. RBAC itself stays unbuilt, deliberately: there is one owner,
who is also the operator, and roles become a requirement when a second person should see some pages and not
others.

### A poll is no longer a run

The office roster is an `artifact` on a 15 s watch interval instead of a render route with a cache bolted on.
A hundred tabs cost one run, no poll leaves a run record, and the door skips the interval entirely while
nobody is listening.

243 tests · mutations 11/11 · clean room 13/13 · playgrounds 4/4. **Left, and it is the last week-sized
item: cells as separate processes, one per copy.**

## 3.1.0 — 2026-08-02

Two things a landed organism could not do, and one design taken three times before it was right.

### Occasions, not ticks

A type now names WHAT happened. The first shape was one `task.ops.tick` that eight cells consumed — a type
meaning "something happened somewhere", which is how one envelope woke eight cells including a Telegram
poll, with no way to wake only the janitor and no way to add one without naming a recipient and killing the
contact rule. The second shape typed ticks by CADENCE, and Romans rejected it: a cadence is a fact about a
DEPLOYMENT, so `consumes = ["task.ops.tick.hour"]` bakes a schedule into a signed, pinned cartridge — the
same mistake as a port in a manifest, for the third time.

What shipped: `task.ops.retention_due` · `task.comms.poll_due` · `task.ops.sweep_due` · `task.brief.due`.
A cell declares what it wants to be told; `config/schedule.json` — overridable per instance — says how
often. `stem-cell due` is called once a minute by a timer and exits; every emission is keyed by its time
bucket, so a daily occasion asked for 1440 times a day is accepted once. No daemon and no state file,
because a scheduler that has to remember is a scheduler that can forget.

**Every page now consumes nothing at all.** A page is not woken by the wire: its snapshot is the door
opening, its render is somebody asking, its watch interval is the door's. The door runs those with a
reserved `serve.self` type that no manifest may consume and nothing fans out — so R1 still holds exactly,
with the same record, budget and throttle.

### A landed release now starts its own windows

`scripts/systemd/` — user units for the console, the pump and a timer for the schedule. No root, nothing
outside the instance the landing already created, and `STEM_CELL_CONSOLE_PORT` named in exactly one place.
Before this, a target that landed cleanly served no pages until somebody typed a command.

All four suites re-run green on the new shape: mutations 11/11, clean room 13/13, playgrounds 4/4, 228
tests. The playground's isolation check had to change with it — it ticks an occasion something consumes,
because a type nobody listens to exits 3 and proves nothing.

## 3.0.0 — 2026-08-02

The organism, re-cut into three layers. v2's rule for being replaced was written down before any of
this was built (`docs/LAYERS.md` §Replacing v2): the same four suites, and not before. All four pass.

| | |
|---|---|
| cells | 14 of 14 ported |
| tests | 224, fourteen packages |
| mutations | 11 of 11 damaged packages refused, signed |
| clean room | 13 of 13, landed signed into a bare node box (9 checks pending on cells nobody has built) |
| playgrounds | 4 of 4 clean, no cross-talk between instances |
| seed | ported, opt-in — it spends real money and is graded from disk |
| landing | 4.0 s of machine time · **2 h 35 m** of real time once thinking and negotiating are counted |

### The one idea

In v2 the boundary between machinery and logic lived in prose, and fourteen cells crossed it: about
1600 lines of plumbing inside cartridges, most of it declarations wearing TypeScript's clothes
(`probes:` in fourteen cells, `needs:` in fourteen, `serve:` in six). A rule only a human can check is a
rule that drifts. So the layers are drawn — medium · cell · genome — and `scripts/lint-layers.ts` checks
them as part of `npm run check`.

### What was code in v2 and is a declaration now

Each removed a whole archetype's worth of plumbing, and each is a closed catalogue the gate can check,
so a cartridge cannot invent an operation.

- **The window.** `[serve]` with five route kinds: `artifact` · `static` · `render` · `invoke` · `emit`.
  Six cells each carried a small web server. A POST is an envelope **through the queue**, so the record,
  the budget, the throttle and the idempotency check are the same ones — a page cannot ask a cell for
  something the wire could not.
- **The port.** Nothing. The organism opens ONE door (`STEM_CELL_CONSOLE_PORT`) and mounts every window
  at `/cell/<name>/`. Nineteen places carried a host or a port; none does now, and the nav is a
  projection of what is MOUNTED, so a tab pointing at a page nobody serves is unreachable rather than
  merely unlikely.
- **Housekeeping.** `executor = "maintain"`. `spool-janitor` is a manifest and nothing else — no code at
  all, which is the strongest form the claim can take.
- **Reading the organism.** `executor = "observe"` with a view from a catalogue. An observer gets a
  projection as data and never learns where the journal lives.
- **`backend`, `cycle`, `probes`.** Which model answers is the medium's business; a tick is an ordinary
  envelope, so a gateway is triggered rather than self-driving; and a probe was always a declaration.

### New in layer 2

- **A2A+ envelopes** — their shape, our routing, our version pin.
- **One way in.** `invoke` builds an envelope and works the queue, so parameters are not a second path.
- **Evidence wins, structurally**: a claimed-but-missing artifact is `needs_human`, never `ok`.
- **The budget lease** — authorize(cap) → capture(actual); refusal is anabiosis, not overdraft.
- **The indexed journal** (SQLite) with `since`/`limit`: the organism view over 100k events went
  1882 ms → 393 ms without deleting anything.
- **`max_age_ms`** on a render route: a reload is a read, and only a stale artifact is work.
- **The cheapening loop's report** — `stem-cell cost`, and `stem-cell trust` to clear a de-optimized
  step, which stays a human act.
- **The landing stopwatch** — machine stages timed, human stages typed in, because the second number is
  the one a client recognises.

### The fourteen cells

`day-brief` · `spool-janitor` · `task-intake` · `human-inbox` · `dashboard` · `office` · `crm-view` ·
`doc-search` · `code-graph` · `telegram-gateway` · `jira-spec-drafter` · `ticket-triage` · `nurse` ·
`cell-smith`.

Two decisions inside that list are worth naming. The **nurse only issues verdicts** and never acts, so
every type she produces is a fact (`complexity_exceeded`, not `differentiation_requested` — v2 produced
the imperative and nothing consumed it). And **cell-smith was ported last on purpose**: it writes cells,
so it had to be taught the new shape or it would reintroduce v2's plumbing one cartridge at a time. Its
verifier refuses any draft carrying code outside `steps/` — the same rule the repository's own gate
enforces.

### What the suites and the ports found

Sixteen defects, every one found by a test or a suite rather than by reading, and most of them in layer 2
itself. The ones worth remembering:

- **A budget refusal was recorded as a failure.** The step engine caught it before the runtime could, so
  "anabiosis, not overdraft" quietly became: attempt consumed, trouble code raised, and a message the
  organism could not yet afford on its way to the dead letters.
- **`health` never compared the registry with the manifests.** Rename a cell and every light stays green
  while envelopes silently stop arriving.
- **"Nothing to send" was not sayable**, so a gateway's send-receipt was published as an inbound message.
- **A step could not know which inlet it came through**, so a person's reply was routed as a chat message
  and the wire's dedupe swallowed a deliberate restart.
- **`limit: 0` returned everything** from the file journal — found the first time three journal
  implementations were held to one suite.
- **Two renders in the same millisecond shared an idempotency key**, so a reload of a busy page got a
  meaningless 503.
- **The release could not run itself**: `commands.install` omitted the dev dependencies that answer for it.
- **`tick` was silent when nobody was listening.**

### Deliberately not done

Binary cells as separate processes (the door is built so they need no manifest change), offline
vendoring, SSO/RBAC, the instance signing key for locally forged cells, and recon split into shape and
content — **which must exist before forging on a client's machine is switched on at all**.

---

## v2 — frozen

`the private `v2` branch. It keeps the pilot until v3 has run one, and it is not
migrated. Its history is where every regression test in v3 came from.
