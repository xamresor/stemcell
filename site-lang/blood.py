#!/usr/bin/env python3
"""The pages of Stem Cell in Blood: site/blood/ and site/{lv,ru,de}/blood/, their styles, the line in sitemap.xml.
Run after every change here. The switch on the start page is in site/index.html (build.py translates it)."""
import os
S=os.path.join(os.path.dirname(os.path.abspath(__file__)),'../site/')
V='0.1.0'   # the archive: public/build.sh of github.com/xamresor/stemcell-blood puts it into site/download/
L={}
L['en']=dict(title='Stem Cell in Blood: early alpha',desc='Stem Cell is moving to Blood, a compiled language. What is ready, pluses, minuses, measured memory and start time, and the settings.',
sw=('Choose the program', 'release', 'alpha'),dh='Download',ds='The panel: one program that shows your running Stem Cell in the browser. It needs the <a href="{home}#install">ordinary release</a> of Stem Cell, 3.36 or 3.37, and Linux on x86-64 with glibc 2.38 or newer (Ubuntu 24.04, Debian 13).',dn='The fourth line prints a key once. Open http://127.0.0.1:8898 and sign in with it. Started like this, the panel only looks. Without <code>PANEL_LOOK_ONLY</code> its buttons work too; make a copy of the folder first.',da='Download the archive',db='4 MB, its',dc='Settings, sign-in with the company account and how to remove it are in the README inside.',
h1='Stem Cell in Blood.',pill='Early alpha · first parts',
lede='This is Stem Cell as a second program, with its own code and its own repository. We write it anew, piece by piece, in <a href="https://github.com/anomalyco/blood">Blood</a>, a young compiled language. Its panel can be downloaded today. The queue and 39 of the 42 cells are ready as source code to build yourself. For daily work <a href="{home}#install">install the ordinary release</a>.',
m='How much lighter it is',msub='Two programs were written again and put next to the old ones.',
bars=[('Tasks in work at the same moment, 4 GB of memory','Release','220',220,'1000',1000,1000),('300 questions to one cell at once, all answered in','Release','3.3 s',3.3,'2.1 s',2.1,3.3),('Memory of the queue program','Release','59 MB',59,'11 MB',11,59),('Start of the queue program','Release','56–64 ms',64,'6–16 ms',16,64),('Memory of a worker that counts site visitors','Release','24 MB',24,'14 MB',14,59),('Processor time of one run of that worker','Release','71 ms',71,'15 ms',15,71)],
same='Two things did not get faster. An empty task only waits for the disk: about 750 a second go through the queue in both. The worker that counts visitors waits for the network, 2.1 seconds in both.',
p='Pluses',pl=[('39 of the 42 cells','We ran them next to the ordinary release on the same files and compared the queue, the journal and every file they left. All 73 checks passed. An action outside, such as a letter, is marked before it starts, so after a crash it is not repeated blindly.'),('It moves piece by piece','Programs of both versions worked on one queue file at the same time. Of 6000 messages none was taken twice.'),('A crash loses nothing','We killed the worker ten times in the middle of its work. Of 3000 messages none was lost.'),('The same rules','All 24 tests of the queue pass: lease, retry, no doubles, and a stop when the file is from a newer release.'),('One file','The queue program is a single file of 4.9 MB. It needs nothing else on the machine.'),('A panel and a journal','New: a page that shows what waits, what gave up, which steps failed and what was spent. A message that gave up is sent again with one button, and the workers can be stopped for a while. The panel writes down who pressed what. People come in with a key or with the company account. It works with the files of today’s release.')],
n='Minuses',nl=[('It is only a start','The cells were tried with stand-ins for the model, Telegram, mail and web sites; none has done real work outside yet. The doorbell that wakes a worker at once is missing, and so are the three cells that write code. On our own install only the panel works, and it only looks.'),('The work does not get faster','Most of the time a worker waits for a model or for a service. A smaller program does not change that.'),('A new step needs a build','In the ordinary release a model writes a new step and it is loaded on the fly. Blood has to be built first.'),('The language is young','Blood is at 0.0.30. Its authors call it an early pre-alpha and promise no compatibility before 1.0. Its SQLite is written anew and young too.')],
s='Settings',sub2='The queue takes the same values as in the ordinary release.',th=('Setting','Value','What it does'),
st=[('File','SQLite, schema 2','the same file the release uses'),('<code>lease_ms</code>','120 000','two minutes for a message; after that another copy may take it'),('<code>max_attempts</code>','5','a message that kills its worker five times is put aside'),('<code>busy_ms</code>','20 000','how long to wait while another program writes'),('<code>synchronous</code>','FULL','a power cut does not take the last messages')],
hm='How it was measured',how='On 1 January 2027 on one laptop, with Blood 0.0.30. The worker of the ordinary release was measured with one network connection, like the one in Blood; the worker that runs today opens forty and needs 289 ms. Trust the direction more than the second digit. Tasks at the same moment: each worker keeps one task for eight seconds, as if it waited for a model, and all share one queue file. The ordinary release stops at the memory: 220 workers took 3.9 GB, 260 did not fit. 1000 workers in Blood took 1.7 GB; with 1500 they got in each other’s way at the file. What a model on your own machine needs comes on top. Questions at once: the cell <code>pipeline-tracker</code> reads a contact book of 200 people from the disk for each question, counts the days and writes the answer; 300 questions lie in the queue, one worker, the middle of three rounds, and the answers are the same letter by letter. Both keep the same journal, line by line; the ordinary release also writes two files for each run. Repeat it: <code>race/ask.py</code> and <code>race/peak.py</code> in the repository.',
ki='Knowledge Index has gone further: its whole server already answers in Blood.',kil='See its page',foot='Background picture: idea and prompt by Romans Sereda, drawn with AI.',src='Source',cc='The code is in a repository of its own, apart from the release:')
L['ru']=dict(title='Stem Cell на Blood: ранняя альфа',desc='Stem Cell переезжает на Blood, компилируемый язык. Что готово, плюсы, минусы, замеры памяти и запуска, настройки.',
sw=('Выберите программу', 'выпуск', 'альфа'),dh='Скачать',ds='Панель: одна программа, которая показывает в браузере ваш работающий Stem Cell. Нужны <a href="{home}#install">обычный выпуск</a> Stem Cell, 3.36 или 3.37, и Linux на x86-64 с glibc 2.38 или новее (Ubuntu 24.04, Debian 13).',dn='Четвёртая строка один раз печатает ключ. Откройте http://127.0.0.1:8898 и войдите с ним. При таком запуске панель только смотрит. Без <code>PANEL_LOOK_ONLY</code> работают и кнопки; сначала сделайте копию папки.',da='Скачать архив',db='4 МБ, его',dc='Настройки, вход через учётную запись компании и как всё убрать — в README внутри.',
h1='Stem Cell на Blood.',pill='Ранняя альфа · первые части',
lede='Это Stem Cell как вторая программа, со своим кодом и своим репозиторием. Мы пишем его заново, по частям, на <a href="https://github.com/anomalyco/blood">Blood</a>, молодом компилируемом языке. Панель можно скачать уже сегодня. Очередь и 39 клеток из 42 готовы в исходном коде, их надо собрать самому. Для ежедневной работы <a href="{home}#install">ставьте обычный выпуск</a>.',
m='Насколько он легче',msub='Две программы написаны заново и поставлены рядом со старыми.',
bars=[('Задач в работе одновременно, 4 ГБ памяти','Выпуск','220',220,'1000',1000,1000),('300 вопросов одной клетке разом, все ответы за','Выпуск','3,3 с',3.3,'2,1 с',2.1,3.3),('Память программы очереди','Выпуск','59 МБ',59,'11 МБ',11,59),('Запуск программы очереди','Выпуск','56–64 мс',64,'6–16 мс',16,64),('Память работника, который считает посетителей сайтов','Выпуск','24 МБ',24,'14 МБ',14,59),('Время процессора на один запуск этого работника','Выпуск','71 мс',71,'15 мс',15,71)],
same='Две вещи быстрее не стали. Пустая задача только ждёт диск: через очередь проходит около 750 в секунду у обеих версий. Работник, который считает посетителей, ждёт сеть: 2,1 секунды у обеих.',
p='Плюсы',pl=[('39 клеток из 42','Мы запускали их рядом с обычным выпуском на одних и тех же файлах и сверяли очередь, журнал и каждый файл после них. Все 73 проверки прошли. Действие наружу, например письмо, отмечается до начала, поэтому после сбоя его не повторяют вслепую.'),('Переезжает по частям','Программы обеих версий работали с одним файлом очереди одновременно. Из 6000 сообщений ни одно не взято дважды.'),('Сбой ничего не теряет','Мы десять раз убили работника посреди дела. Из 3000 сообщений не потеряно ни одного.'),('Правила те же','Проходят все 24 теста очереди: аренда, повтор, защита от двойников и отказ, если файл от более нового выпуска.'),('Один файл','Программа очереди — один файл на 4,9 МБ. Больше ей на машине ничего не нужно.'),('Панель и журнал','Новое: страница показывает, что ждёт, от чего работники отказались, какие шаги не удались и сколько потрачено. Отказ отправляют заново одной кнопкой, а работников можно на время остановить. Панель записывает, кто что нажал. Входят по ключу или через учётную запись компании. Она работает с файлами сегодняшнего выпуска.')],
n='Минусы',nl=[('Это только начало','Клетки проверены с подставными моделью, Telegram, почтой и сайтами; настоящей работы снаружи ни одна ещё не делала. Нет звонка, который сразу будит работника, и трёх клеток, которые сами пишут код. На нашей установке работает только панель, и она только смотрит.'),('Сама работа быстрее не станет','Большую часть времени работник ждёт модель или чужой сервис. Маленькая программа этого не меняет.'),('Новый шаг надо собирать','В обычном выпуске модель пишет новый шаг, и он подключается на ходу. Blood надо сначала собрать.'),('Язык молодой','У Blood версия 0.0.30. Авторы называют её ранней пре-альфой и не обещают совместимости до 1.0. SQLite в нём написан заново и тоже молод.')],
s='Настройки',sub2='Значения у очереди те же, что у обычного выпуска.',th=('Настройка','Значение','Что делает'),
st=[('Файл','SQLite, схема 2','тот же файл, что у выпуска'),('<code>lease_ms</code>','120 000','две минуты на сообщение, потом его может взять другая копия'),('<code>max_attempts</code>','5','сообщение, которое пять раз убило работника, откладывается'),('<code>busy_ms</code>','20 000','сколько ждать, пока пишет другая программа'),('<code>synchronous</code>','FULL','отключение света не уносит последние сообщения')],
hm='Как измеряли',how='1 января 2027 года на одном ноутбуке, Blood 0.0.30. Работника обычного выпуска мерили с одним сетевым соединением, как у версии на Blood; тот, что работает сегодня, открывает сорок и тратит 289 мс. Верьте направлению больше, чем второй цифре. Задачи одновременно: каждый работник держит одну задачу восемь секунд, как будто ждёт модель, и у всех один файл очереди. Обычный выпуск упирается в память: 220 работников заняли 3,9 ГБ, 260 не поместились. 1000 работников на Blood заняли 1,7 ГБ, а при 1500 они уже мешали друг другу у файла. Память для модели на вашей машине считается сверху. Вопросы разом: клетка <code>pipeline-tracker</code> на каждый вопрос читает с диска книгу контактов на 200 человек, считает дни и пишет ответ; в очереди лежит 300 вопросов, работник один, взят средний из трёх кругов, ответы совпали буква в букву. Обе версии ведут один и тот же журнал, он совпал строка в строку; обычный выпуск ещё пишет по два файла на каждый запуск. Повторить: <code>race/ask.py</code> и <code>race/peak.py</code> в репозитории.',
ki='Knowledge Index ушёл дальше: весь его сервер уже отвечает на Blood.',kil='Открыть его страницу',foot='Фоновая картинка: идея и промпт Романа Середы, нарисована ИИ.',src='Исходный код',cc='Код живёт в своём репозитории, отдельно от выпуска:')
L['lv']=dict(title='Stem Cell valodā Blood: agrīna alfa',desc='Stem Cell pāriet uz Blood, kompilējamu valodu. Kas ir gatavs, plusi, mīnusi, izmērītā atmiņa un starta laiks, iestatījumi.',
sw=('Izvēlies programmu', 'laidiens', 'alfa'),dh='Lejupielādēt',ds='Panelis: viena programma, kas pārlūkā rāda tavu strādājošo Stem Cell. Vajag Stem Cell <a href="{home}#install">parasto laidienu</a>, 3.36 vai 3.37, un Linux uz x86-64 ar glibc 2.38 vai jaunāku (Ubuntu 24.04, Debian 13).',dn='Ceturtā rinda vienreiz izdrukā atslēgu. Atver http://127.0.0.1:8898 un ienāc ar to. Šādi palaists, panelis tikai skatās. Bez <code>PANEL_LOOK_ONLY</code> strādā arī pogas; vispirms uztaisi mapes kopiju.',da='Lejupielādēt arhīvu',db='4 MB, tā',dc='Iestatījumi, ienākšana ar uzņēmuma kontu un noņemšana ir aprakstīta README failā arhīvā.',
h1='Stem Cell valodā Blood.',pill='Agrīna alfa · pirmās daļas',
lede='Šis ir Stem Cell kā otra programma, ar savu kodu un savu repozitoriju. Mēs to rakstām no jauna, pa daļām, valodā <a href="https://github.com/anomalyco/blood">Blood</a>, jaunā kompilējamā valodā. Paneli var lejupielādēt jau šodien. Rinda un 39 no 42 šūnām ir gatavas pirmkodā, tās jāuzbūvē pašam. Ikdienas darbam <a href="{home}#install">instalē parasto laidienu</a>.',
m='Cik vieglāks tas ir',msub='Divas programmas ir uzrakstītas no jauna un noliktas blakus vecajām.',
bars=[('Uzdevumi darbā vienlaikus, 4 GB atmiņas','Laidiens','220',220,'1000',1000,1000),('300 jautājumi vienai šūnai uzreiz, visas atbildes','Laidiens','3,3 s',3.3,'2,1 s',2.1,3.3),('Rindas programmas atmiņa','Laidiens','59 MB',59,'11 MB',11,59),('Rindas programmas starts','Laidiens','56–64 ms',64,'6–16 ms',16,64),('Atmiņa darbiniekam, kas skaita vietņu apmeklētājus','Laidiens','24 MB',24,'14 MB',14,59),('Procesora laiks vienai šī darbinieka palaišanai','Laidiens','71 ms',71,'15 ms',15,71)],
same='Divas lietas ātrākas nekļuva. Tukšs uzdevums tikai gaida disku: caur rindu sekundē iet ap 750 abās versijās. Darbinieks, kas skaita apmeklētājus, gaida tīklu, 2,1 sekundi abās.',
p='Plusi',pl=[('39 no 42 šūnām','Mēs tās palaidām blakus parastajam laidienam ar vieniem un tiem pašiem failiem un salīdzinājām rindu, žurnālu un katru failu, kas palika pēc tām. Visas 73 pārbaudes izturētas. Darbība uz āru, piemēram, vēstule, tiek atzīmēta pirms sākuma, tāpēc pēc avārijas to neatkārto akli.'),('Pāriet pa daļām','Abu versiju programmas vienlaikus strādāja ar vienu rindas failu. No 6000 ziņojumiem neviens netika paņemts divreiz.'),('Avārija neko nepazaudē','Mēs desmit reizes nogalinājām darbinieku darba vidū. No 3000 ziņojumiem nav zudis neviens.'),('Noteikumi tie paši','Iziet visi 24 rindas testi: noma, atkārtojums, aizsardzība pret dublikātiem un atteikums, ja fails ir no jaunāka laidiena.'),('Viens fails','Rindas programma ir viens 4,9 MB fails. Nekas cits datorā tai nav vajadzīgs.'),('Panelis un žurnāls','Jaunums: lapa rāda, kas gaida, no kā darbinieki atteicās, kuri soļi neizdevās un cik iztērēts. Atteikto ziņojumu ar vienu pogu sūta vēlreiz, un darbiniekus var uz laiku apturēt. Panelis pieraksta, kurš ko nospieda. Ienāk ar atslēgu vai ar uzņēmuma kontu. Tas strādā ar pašreizējā laidiena failiem.')],
n='Mīnusi',nl=[('Tas ir tikai sākums','Šūnas pārbaudītas ar modeļa, Telegram, pasta un vietņu aizstājējiem; īstu darbu ārpusē vēl neviena nav darījusi. Trūkst zvana, kas darbinieku pamodina uzreiz, un trīs šūnu, kas pašas raksta kodu. Mūsu pašu instalācijā strādā tikai panelis, un tas tikai skatās.'),('Pats darbs ātrāks nekļūst','Lielāko daļu laika darbinieks gaida modeli vai svešu servisu. Mazāka programma to nemaina.'),('Jauns solis ir jāuzbūvē','Parastajā laidienā modelis uzraksta jaunu soli, un tas tiek ielādēts darba laikā. Blood vispirms ir jāuzbūvē.'),('Valoda ir jauna','Blood versija ir 0.0.30. Autori to sauc par agrīnu pirmsalfu un nesola saderību pirms 1.0. SQLite tajā ir uzrakstīts no jauna un arī ir jauns.')],
s='Iestatījumi',sub2='Rindai ir tās pašas vērtības, kas parastajam laidienam.',th=('Iestatījums','Vērtība','Ko dara'),
st=[('Fails','SQLite, shēma 2','tas pats fails, ko lieto laidiens'),('<code>lease_ms</code>','120 000','divas minūtes ziņojumam, pēc tam to var paņemt cita kopija'),('<code>max_attempts</code>','5','ziņojumu, kas piecas reizes nogalinājis darbinieku, noliek malā'),('<code>busy_ms</code>','20 000','cik ilgi gaidīt, kamēr raksta cita programma'),('<code>synchronous</code>','FULL','strāvas zudums nepaņem līdzi pēdējos ziņojumus')],
hm='Kā mērīts',how='2027. gada 1. janvārī vienā klēpjdatorā, Blood 0.0.30. Parastā laidiena darbinieks mērīts ar vienu tīkla savienojumu, tāpat kā Blood versija; tas, kas strādā šodien, atver četrdesmit un tērē 289 ms. Uzticies virzienam vairāk nekā otrajam ciparam. Uzdevumi vienlaikus: katrs darbinieks tur vienu uzdevumu astoņas sekundes, it kā gaidītu modeli, un visiem ir viens rindas fails. Parastais laidiens apstājas pie atmiņas: 220 darbinieki aizņēma 3,9 GB, 260 nesatilpa. 1000 darbinieki Blood valodā aizņēma 1,7 GB, bet pie 1500 tie jau traucēja cits citam pie faila. Atmiņa modelim tavā datorā nāk klāt. Jautājumi uzreiz: šūna <code>pipeline-tracker</code> katram jautājumam nolasa no diska kontaktu grāmatu ar 200 cilvēkiem, saskaita dienas un uzraksta atbildi; rindā ir 300 jautājumi, viens darbinieks, ņemts vidējais no trim apļiem, atbildes sakrīt burts burtā. Abas versijas raksta vienu un to pašu žurnālu, tas sakrīt rinda rindā; parastais laidiens vēl raksta divus failus katrai palaišanai. Atkārtot: <code>race/ask.py</code> un <code>race/peak.py</code> repozitorijā.',
ki='Knowledge Index ir ticis tālāk: viss tā serveris jau atbild valodā Blood.',kil='Atvērt tā lapu',foot='Fona attēls: Romana Seredas ideja un uzdevums, zīmējis MI.',src='Pirmkods',cc='Kods dzīvo savā repozitorijā, atsevišķi no laidiena:')
L['de']=dict(title='Stem Cell in Blood: frühe Alpha',desc='Stem Cell zieht nach Blood um, einer kompilierten Sprache. Was fertig ist, Vorteile, Nachteile, gemessener Speicher und Startzeit, Einstellungen.',
sw=('Programm wählen', 'Release', 'Alpha'),dh='Herunterladen',ds='Das Panel: ein Programm, das Ihr laufendes Stem Cell im Browser zeigt. Es braucht das <a href="{home}#install">normale Release</a> von Stem Cell, 3.36 oder 3.37, und Linux auf x86-64 mit glibc 2.38 oder neuer (Ubuntu 24.04, Debian 13).',dn='Die vierte Zeile gibt einmal einen Schlüssel aus. Öffnen Sie http://127.0.0.1:8898 und melden Sie sich damit an. So gestartet, schaut das Panel nur zu. Ohne <code>PANEL_LOOK_ONLY</code> gehen auch die Knöpfe; machen Sie vorher eine Kopie des Ordners.',da='Archiv herunterladen',db='4 MB, sein',dc='Einstellungen, Anmeldung mit dem Firmenkonto und das Entfernen stehen in der README im Archiv.',
h1='Stem Cell in Blood.',pill='Frühe Alpha · erste Teile',
lede='Das ist Stem Cell als zweites Programm, mit eigenem Code und eigenem Repository. Wir schreiben es Stück für Stück neu, in <a href="https://github.com/anomalyco/blood">Blood</a>, einer jungen kompilierten Sprache. Das Panel können Sie heute schon herunterladen. Die Warteschlange und 39 der 42 Zellen liegen als Quellcode bereit, den Sie selbst bauen. Für die tägliche Arbeit <a href="{home}#install">installieren Sie das normale Release</a>.',
m='Wie viel leichter es ist',msub='Zwei Programme sind neu geschrieben und neben die alten gestellt.',
bars=[('Aufgaben gleichzeitig in Arbeit, 4 GB Speicher','Release','220',220,'1000',1000,1000),('300 Fragen auf einmal an eine Zelle, alles beantwortet in','Release','3,3 s',3.3,'2,1 s',2.1,3.3),('Speicher des Warteschlangen-Programms','Release','59 MB',59,'11 MB',11,59),('Start des Warteschlangen-Programms','Release','56–64 ms',64,'6–16 ms',16,64),('Speicher eines Arbeiters, der Website-Besucher zählt','Release','24 MB',24,'14 MB',14,59),('Prozessorzeit für einen Lauf dieses Arbeiters','Release','71 ms',71,'15 ms',15,71)],
same='Zwei Dinge wurden nicht schneller. Eine leere Aufgabe wartet nur auf die Platte: Durch die Warteschlange gehen in beiden Versionen etwa 750 pro Sekunde. Der Arbeiter, der Besucher zählt, wartet auf das Netz, 2,1 Sekunden in beiden.',
p='Vorteile',pl=[('39 der 42 Zellen','Wir ließen sie neben dem normalen Release auf denselben Dateien laufen und verglichen die Warteschlange, das Journal und jede Datei danach. Alle 73 Prüfungen sind bestanden. Eine Handlung nach außen, etwa ein Brief, wird vor dem Beginn vermerkt und nach einem Absturz nicht blind wiederholt.'),('Der Umzug geht Stück für Stück','Programme beider Versionen arbeiteten gleichzeitig an einer Warteschlangendatei. Von 6000 Nachrichten wurde keine doppelt genommen.'),('Ein Absturz verliert nichts','Wir haben den Arbeiter zehnmal mitten in der Arbeit beendet. Von 3000 Nachrichten ging keine verloren.'),('Dieselben Regeln','Alle 24 Tests der Warteschlange laufen durch: Frist, Wiederholung, keine Doppelten und ein Halt, wenn die Datei aus einem neueren Release stammt.'),('Eine Datei','Das Programm ist eine einzige Datei von 4,9 MB. Mehr braucht es auf dem Rechner nicht.'),('Ein Panel und ein Protokoll','Neu: eine Seite zeigt, was wartet, was aufgegeben wurde, welche Schritte fehlschlugen und was ausgegeben wurde. Eine aufgegebene Nachricht schickt man mit einem Knopf noch einmal los, und die Arbeiter lassen sich für eine Weile anhalten. Das Panel hält fest, wer was gedrückt hat. Man meldet sich mit einem Schlüssel oder mit dem Firmenkonto an. Es arbeitet mit den Dateien des heutigen Release.')],
n='Nachteile',nl=[('Es ist erst der Anfang','Die Zellen wurden mit Attrappen für Modell, Telegram, Mail und Webseiten geprüft; echte Arbeit draußen hat noch keine getan. Es fehlen die Klingel, die einen Arbeiter sofort weckt, und die drei Zellen, die selbst Code schreiben. In unserer eigenen Installation läuft nur das Panel, und es schaut nur zu.'),('Die Arbeit selbst wird nicht schneller','Die meiste Zeit wartet ein Arbeiter auf ein Modell oder einen Dienst. Ein kleineres Programm ändert das nicht.'),('Ein neuer Schritt muss gebaut werden','Im normalen Release schreibt ein Modell einen neuen Schritt, und er wird im Betrieb geladen. Blood muss man erst bauen.'),('Die Sprache ist jung','Blood steht bei 0.0.30. Die Autoren nennen es eine frühe Pre-Alpha und versprechen vor 1.0 keine Kompatibilität. Sein SQLite ist neu geschrieben und ebenfalls jung.')],
s='Einstellungen',sub2='Die Warteschlange hat dieselben Werte wie im normalen Release.',th=('Einstellung','Wert','Was sie tut'),
st=[('Datei','SQLite, Schema 2','dieselbe Datei wie im Release'),('<code>lease_ms</code>','120 000','zwei Minuten für eine Nachricht, danach darf eine andere Kopie sie nehmen'),('<code>max_attempts</code>','5','eine Nachricht, die ihren Arbeiter fünfmal beendet hat, wird beiseitegelegt'),('<code>busy_ms</code>','20 000','wie lange gewartet wird, während ein anderes Programm schreibt'),('<code>synchronous</code>','FULL','ein Stromausfall nimmt die letzten Nachrichten nicht mit')],
hm='Wie gemessen wurde',how='Am 1. Januar 2027 auf einem Laptop, mit Blood 0.0.30. Der Arbeiter des normalen Release wurde mit einer Netzverbindung gemessen, wie der in Blood; der heute laufende öffnet vierzig und braucht 289 ms. Trauen Sie der Richtung mehr als der zweiten Ziffer. Aufgaben gleichzeitig: Jeder Arbeiter hält eine Aufgabe acht Sekunden, als wartete er auf ein Modell, und alle teilen sich eine Warteschlangendatei. Das normale Release stößt an den Speicher: 220 Arbeiter brauchten 3,9 GB, 260 passten nicht hinein. 1000 Arbeiter in Blood brauchten 1,7 GB; bei 1500 standen sie sich an der Datei im Weg. Speicher für ein Modell auf Ihrem Rechner kommt dazu. Fragen auf einmal: Die Zelle <code>pipeline-tracker</code> liest für jede Frage ein Kontaktbuch mit 200 Personen von der Platte, zählt die Tage und schreibt die Antwort; 300 Fragen liegen in der Warteschlange, ein Arbeiter, der mittlere von drei Durchgängen, und die Antworten sind Buchstabe für Buchstabe gleich. Beide führen dasselbe Journal, Zeile für Zeile gleich; das normale Release schreibt zusätzlich zwei Dateien zu jedem Lauf. Zum Nachmessen: <code>race/ask.py</code> und <code>race/peak.py</code> im Repository.',
ki='Knowledge Index ist weiter: sein ganzer Server antwortet schon in Blood.',kil='Zu seiner Seite',foot='Hintergrundbild: Idee und Prompt von Romans Sereda, mit KI gezeichnet.',src='Quellcode',cc='Der Code hat ein eigenes Repository, getrennt vom Release:')
CSS='''/* Stem Cell in Blood: graphite, steel and one red in a few small places and in the picture. */
@font-face{font-family:Geist;src:url(../fonts/Geist-Variable.woff2) format('woff2');font-weight:100 900;font-display:swap}
@font-face{font-family:'Geist Mono';src:url(../fonts/GeistMono-Variable.woff2) format('woff2');font-weight:100 900;font-display:swap}
@view-transition{navigation:auto}
/* night is the look at first; day is chosen with the button in the corner and kept in the browser */
:root{color-scheme:dark;--bg:#1b0a0a;--bg-2:#2a1615;--wash:#331514;--line:#4a2b29;--text:#FBEEE8;--muted:#D6B8AE;--steel:#FF9A78;--old:#5A3A36;--red:#E5343D;--glint:#73787c;--blend:color-dodge;--art:url(heat-dark.webp);--heat:linear-gradient(100deg,#D2262F 0%,#E5343D 26%,#F4752E 66%,#FFC24A 100%);--sans:Geist,ui-sans-serif,system-ui,sans-serif;--mono:'Geist Mono',ui-monospace,monospace}
html.day{color-scheme:light;--bg:#fbf2ea;--bg-2:#fffaf4;--wash:#f6e2d1;--line:#e4cdbc;--text:#231210;--muted:#634640;--steel:#B01F33;--old:#D9BFB4;--glint:#c2c8cc;--blend:color-burn;--art:url(heat-light.webp)}
*{box-sizing:border-box}
body{margin:0;background:var(--bg);color:var(--text);font:17px/1.6 var(--sans);-webkit-font-smoothing:antialiased}
a{color:inherit;text-underline-offset:4px;text-decoration-thickness:1px}
main a{color:var(--steel)}
a:hover{color:var(--red)}
:focus-visible{outline:2px solid var(--steel);outline-offset:3px}
.wrap{max-width:1180px;margin:0 auto;padding:0 clamp(20px,4vw,48px)}
code{font:.92em var(--mono)}
.top{display:flex;align-items:center;justify-content:space-between;gap:20px;padding-top:22px;font:14px/1 var(--mono);color:var(--muted)}
.top a{text-decoration:none;display:inline-block;padding:8px 0}
.top .brand{display:flex;gap:9px;align-items:center;font:600 16px/1 var(--sans);color:var(--text)}
main{background:linear-gradient(var(--bg),var(--wash) 45%,var(--bg) 78%,var(--wash))}
.right{display:flex;align-items:center;gap:14px}
.sky{width:40px;height:36px;padding:0;border:0;background:none;color:inherit;cursor:pointer}
.sky:hover{color:var(--text)}
.sky svg{display:block;margin:auto}
.sky .sun,html.day .sky .moon{display:none}
html.day .sky .sun{display:block}
.edition{background:linear-gradient(100deg,#0d0505 0%,#260d0e 78%,#5c2322 81.2%,#e5343d 81.5%,#f4752e 82%,#2a0e0f 82.3%,#120606 100%);border-bottom-color:#4a2b29}
.edition a{color:#f3d9d2}
.edition a:hover{background:#3d2220;color:#fff}
.edition a[aria-current]{border-color:#d9a892;background:#fbeee8;color:#1b0a0a}
.top nav a{min-width:36px;text-align:center}
.top nav a[aria-current]{color:var(--text);text-decoration:underline;text-underline-offset:5px}
.hero{position:relative;isolation:isolate;background:var(--bg);padding:44px 0 clamp(70px,10vw,130px);border-bottom:1px solid var(--line);overflow:hidden}
.hero::before{content:"";position:absolute;inset:-20px -22% -20px 8%;z-index:-1;-webkit-mask-image:linear-gradient(90deg,transparent,#000 24%);mask-image:linear-gradient(90deg,transparent,#000 24%);background:var(--art) center/cover no-repeat;filter:hue-rotate(6deg)}
/* the blade drifts a little, and a soft light runs along it; the blend mode lights only the steel and the red */
.hero::after{content:"";position:absolute;z-index:-1;top:0;bottom:0;left:0;width:45%;min-width:320px;pointer-events:none;background:linear-gradient(90deg,transparent,var(--glint),transparent);mix-blend-mode:var(--blend);-webkit-mask-image:linear-gradient(transparent, #000 30%, #000 60%, transparent);mask-image:linear-gradient(transparent, #000 30%, #000 60%, transparent);transform:translateX(-190%) skewX(-24deg)}
@media (prefers-reduced-motion:no-preference){.hero::before{animation:drift 13s ease-in-out infinite alternate}.hero::after{animation:glint 20s ease-in-out infinite}}
@keyframes drift{from{transform:translate(-22px,9px)}to{transform:translate(22px,-9px)}}
@keyframes glint{from{transform:translateX(-190%) skewX(-24deg)}75%,to{transform:translateX(360%) skewX(-24deg)}}
h1{font-weight:500;font-size:clamp(42px,7vw,96px);line-height:1;letter-spacing:-.04em;margin:clamp(90px,15vw,190px) 0 28px;max-width:8em}
.pill{display:inline-block;margin:0;padding:6px 14px;border-radius:4px;background:var(--heat);font:600 14px/1.4 var(--mono);color:#1b090d}
.lede{max-width:37em;margin:24px 0 0;font-size:clamp(17px,1.5vw,19px);text-shadow:0 0 12px var(--bg)}
section{padding:clamp(60px,8vw,104px) 0;border-bottom:1px solid var(--line)}
h2{font-weight:500;font-size:clamp(28px,3.4vw,44px);line-height:1.1;letter-spacing:-.025em;margin:0 0 14px}
section h2::before{content:"";display:block;width:72px;height:4px;margin-bottom:18px;background:var(--heat);transform:skewX(-24deg)}
h3{font-weight:500;font-size:20px;letter-spacing:-.01em;margin:0 0 6px}
.sub{color:var(--muted);max-width:36em;margin:0}
.bars{display:grid;grid-template-columns:repeat(2,minmax(0,1fr));gap:44px 64px;margin:48px 0 0}
.bar strong{display:block;font-weight:500;margin-bottom:10px}
.bar div{display:grid;grid-template-columns:minmax(0,1fr) 138px;gap:16px;align-items:center;margin-top:7px;font:14px/1.3 var(--mono);color:var(--muted)}
.bar i{display:block;height:14px;background:var(--old)}
.bar .new{color:var(--text)}
.bar .new i{background:var(--heat);clip-path:polygon(0 0,100% 0,calc(100% - 7px) 100%,0 100%)}
.get{margin:34px 0 26px;padding:20px 22px;max-width:960px;overflow-x:auto;border:1px solid #5a322e;border-left:3px solid var(--red);border-radius:4px;background:#0d0507;font:14px/1.75 var(--mono);color:#f3d9d2}
.more{margin-top:16px}
.same{max-width:40em;margin:44px 0 0;padding-left:16px;border-left:1px solid var(--steel);color:var(--muted)}
.two{display:grid;grid-template-columns:repeat(2,minmax(0,1fr));gap:0 64px}
.two>div>div{padding:22px 0;border-top:1px solid var(--line)}
.two h2{margin-bottom:28px}
.two p{margin:0;color:var(--muted);max-width:34em}
.scroll{overflow-x:auto;margin-top:34px}
table{width:100%;border-collapse:collapse;text-align:left}
th{font:500 13px/1.4 var(--mono);color:var(--muted)}
th,td{padding:13px 24px 13px 0;border-bottom:1px solid var(--line);vertical-align:top}
td:nth-child(2){white-space:nowrap}
.how h2{margin-bottom:18px}
.next{font-size:clamp(20px,2.2vw,27px);line-height:1.35;letter-spacing:-.01em;max-width:28em;margin:44px 0 0}
footer{padding:28px 0 40px;font:13px/1.6 var(--mono);color:var(--muted)}
footer .wrap{display:flex;flex-wrap:wrap;gap:10px 28px;justify-content:space-between}
@media (max-width:760px){.bars,.two{grid-template-columns:minmax(0,1fr)}.two>div+div{margin-top:56px}td:nth-child(2){white-space:normal}th,td{padding-right:14px}}
'''
BAN='''/* the switch on top of every page: Stem Cell on Node, or Stem Cell in Blood. Two programs, each with its own code */
.edition{position:fixed;z-index:30;top:0;left:0;right:0;height:44px;padding:0 12px;display:flex;align-items:center;justify-content:center;gap:6px;background:linear-gradient(100deg,#0b0d0f 0%,#171b1f 78%,#39444d 81.2%,#d2323a 81.5%,#d2323a 81.8%,#1a1f24 82.1%,#0e1113 100%);border-bottom:1px solid #2c343b;font:14px/1.2 Geist,ui-sans-serif,system-ui,sans-serif}
.edition a{display:flex;align-items:center;height:32px;padding:0 14px;border:1px solid transparent;border-radius:4px;color:#c9d2d9;font-weight:500;white-space:nowrap;text-decoration:none;transition:background .2s,color .2s}
.edition a:hover{background:#232a30;color:#fff}
.edition a[aria-current]{border-color:#6f818e;background:#d3dce3;color:#0e1113;font-weight:600}
.edition small{margin-left:8px;font-size:12px;font-weight:400}
.edition a:focus-visible{outline:2px solid #b8c7d2;outline-offset:2px}
@media (max-width:560px){.edition{gap:4px;font-size:13px}.edition a{padding:0 10px}}
@media (prefers-reduced-motion:no-preference){@view-transition{navigation:auto}}
'''
os.makedirs(S+'blood',exist_ok=True)
CSS=CSS.replace('@view-transition{navigation:auto}\n','')
open(S+'blood/blood.css','w').write(CSS); open(S+'blood/banner.css','w').write(BAN)
A=f'stemcell-blood-{V}-linux-x64.tar.gz'
home=lambda l:'/' if l=='en' else f'/{l}/'
U='https://stemcell.sereda.lv'
SKY={'en':'Day or night','lv':'Diena vai nakts','ru':'День или ночь','de':'Tag oder Nacht'}
NAMES={'en':'English','lv':'Latviešu','ru':'Русский','de':'Deutsch'}
for l,d in L.items():
    H=home(l); ki='https://knowledge-index.sereda.lv/'+('' if l=='en' else l+'/')+'blood'
    alt=''.join(f'<link rel="alternate" hreflang="{k}" href="{U}{home(k)}blood/">\n' for k in ('en','lv','ru','de'))+f'<link rel="alternate" hreflang="x-default" href="{U}/blood/">'
    langs=''.join(f'<a href="{home(k)}blood/" hreflang="{k}" lang="{k}" aria-label="{NAMES[k]}"'+(' aria-current="page"' if k==l else '')+f'>{k.upper()}</a>' for k in ('en','lv','ru','de'))
    bars='\n'.join(f'      <div class="bar"><strong>{a}</strong><div><i style="width:{100*v/m:.0f}%"></i><span>{o}: {t}</span></div><div class="new"><i style="width:{100*v2/m:.0f}%"></i><span>Blood: {t2}</span></div></div>' for a,o,t,v,t2,v2,m in d['bars'])
    lst=lambda x:'\n'.join(f'      <div><h3>{a}</h3><p>{b}</p></div>' for a,b in x)
    rows='\n'.join('        <tr>'+''.join(f'<td>{c}</td>' for c in r)+'</tr>' for r in d['st'])
    html=f'''<!doctype html>
<html lang="{l}">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>{d['title']}</title>
<meta name="description" content="{d['desc']}">
<meta name="theme-color" content="#1e0810">
<script>try{{if(localStorage.getItem("blood-sky")==="day")document.documentElement.classList.add("day")}}catch(e){{}}</script>
<script defer src="https://stats.sereda.lv/script.js" data-website-id="d5c5ba4d-6ff3-4c02-92eb-a69d2c0f7622"></script>
<link rel="icon" href="/favicon.svg" type="image/svg+xml">
<link rel="canonical" href="{U}{H}blood/">
{alt}
<meta property="og:type" content="website">
<meta property="og:url" content="{U}{H}blood/">
<meta property="og:title" content="{d['title']}">
<meta property="og:description" content="{d['desc']}">
<meta property="og:image" content="{U}/og.png">
<meta name="twitter:card" content="summary_large_image">
<link rel="stylesheet" href="/blood/banner.css">
<link rel="stylesheet" href="/blood/blood.css">
</head>
<body>
<nav class="edition" aria-label="{d['sw'][0]}"><a href="{H}" data-umami-event="blood-version" data-umami-event-on="false">Stem Cell<small>{d['sw'][1]}</small></a><a href="{H}blood/" aria-current="true">Blood<small>{d['sw'][2]}</small></a></nav>
<header class="hero">
  <div class="wrap">
    <div class="top"><a class="brand" href="{H}blood/"><svg width="18" height="18" viewBox="0 0 18 18" aria-hidden="true"><circle cx="9" cy="9" r="7.5" fill="none" stroke="currentColor" stroke-width="1.5"/><circle cx="6.5" cy="7.5" r="1.6" fill="#E5343D"/><circle cx="11.5" cy="10.5" r="1.6" fill="#F4752E"/></svg>Stem Cell</a><div class="right"><nav aria-label="Language">{langs}</nav><button class="sky" type="button" aria-label="{SKY[l]}" title="{SKY[l]}"><svg class="moon" width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linejoin="round" aria-hidden="true"><path d="M21 13A9 9 0 1 1 11 3a7 7 0 0 0 10 10z"/></svg><svg class="sun" width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" aria-hidden="true"><circle cx="12" cy="12" r="4.5"/><path d="M12 2v2M12 20v2M2 12h2M20 12h2M5 5l1.4 1.4M17.6 17.6L19 19M5 19l1.4-1.4M17.6 6.4L19 5"/></svg></button></div></div>
    <h1>{d['h1']}</h1>
    <p class="pill">{d['pill']}</p>
    <p class="lede">{d['lede'].format(home=H)}</p>
  </div>
</header>
<main>
<section id="download">
  <div class="wrap">
    <h2>{d['dh']}</h2>
    <p class="sub">{d['ds'].format(home=H)}</p>
    <pre class="get">curl -fsSLO {U}/download/{A}
tar xzf {A}
mkdir -p -m 700 ~/.stem-panel
stemcell-blood/panel key me ~/.stem-panel
PANEL_LOOK_ONLY=true stemcell-blood/panel ~/stem-cell/state/out ~/.stem-panel</pre>
    <p class="sub">{d['dn']}</p>
    <p class="sub more"><a href="/download/{A}" data-umami-event="blood-download">{d['da']}</a>, {d['db']} <a href="/download/{A}.sha256">SHA-256</a>. {d['dc']}</p>
    <p class="sub more">{d['cc']} <a href="https://github.com/xamresor/stemcell-blood" data-umami-event="source" data-umami-event-from="blood">stemcell-blood</a>, AGPL-3.0.</p>
  </div>
</section>
<section>
  <div class="wrap">
    <h2>{d['m']}</h2>
    <p class="sub">{d['msub']}</p>
    <div class="bars">
{bars}
    </div>
    <p class="same">{d['same']}</p>
  </div>
</section>
<section>
  <div class="wrap two">
    <div>
      <h2>{d['p']}</h2>
{lst(d['pl'])}
    </div>
    <div>
      <h2>{d['n']}</h2>
{lst(d['nl'])}
    </div>
  </div>
</section>
<section>
  <div class="wrap">
    <h2>{d['s']}</h2>
    <p class="sub">{d['sub2']}</p>
    <div class="scroll"><table>
      <thead><tr>{''.join(f'<th>{x}</th>' for x in d['th'])}</tr></thead>
      <tbody>
{rows}
      </tbody>
    </table></div>
  </div>
</section>
<section class="how">
  <div class="wrap">
    <h2>{d['hm']}</h2>
    <p class="sub">{d['how']}</p>
    <p class="next">{d['ki']} <a href="{ki}" data-umami-event="ki-blood">{d['kil']}</a></p>
  </div>
</section>
</main>
<footer><div class="wrap"><span>Stem Cell. AGPL-3.0. Romans Sereda, Riga.</span><span>{d['foot']}</span><span><a href="https://github.com/xamresor/stemcell-blood" data-umami-event="source" data-umami-event-from="blood">{d['src']}</a></span></div></footer>
<script>document.querySelector(".sky").onclick=()=>{{const day=document.documentElement.classList.toggle("day");try{{localStorage.setItem("blood-sky",day?"day":"night")}}catch(e){{}}}}</script>
</body>
</html>
'''
    f=S+('' if l=='en' else l+'/')+'blood/index.html'; os.makedirs(os.path.dirname(f),exist_ok=True); open(f,'w').write(html)
# sitemap
p=S+'sitemap.xml'; s=open(p).read()
if '/blood/' not in s:
    al=''.join(f'<xhtml:link rel="alternate" hreflang="{k}" href="{U}{home(k)}blood/"/>' for k in ('en','lv','ru','de'))+f'<xhtml:link rel="alternate" hreflang="x-default" href="{U}/blood/"/>'
    s=s.replace('</urlset>',''.join(f'<url><loc>{U}{home(k)}blood/</loc>{al}</url>\n' for k in ('en','lv','ru','de'))+'</urlset>'); open(p,'w').write(s)
