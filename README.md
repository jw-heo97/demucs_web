# Demucs Web

YouTube 음원을 스템(드럼·베이스·보컬·기타)으로 분리하고, 곡의 마디·박자를 잡아
**메트로놈과 함께 연습**하는 셀프호스팅 웹 앱.
Windows에서 직접 돌리기 어려운 조합(최신 GPU + CUDA + demucs)을 Docker로 해결한다.

## 무엇을 할 수 있나

- **음원 분리** — YouTube 주소를 넣으면 4스템으로 나눈다 (GPU 기준 5분 곡에 약 40초)
- **멀티트랙 믹서** — 스템을 동시 재생하며 볼륨·음소거·솔로. 보컬을 끄면 그 자리에서 MR
- **송 맵** — 파형에서 첫박을 직접 찍어 마디를 잡는다. 박자표(4/4·3/4·6/8) 변화,
  구간 이름(Intro·Verse·Chorus), 마디별로 소리 낼 박까지 지정
- **메트로놈** — 구성표대로 클릭 트랙 생성. 연습용·원곡용처럼 여러 버전 저장
- **믹스 다운로드** — 지금 들리는 조합만 한 파일로. 예비박을 앞에 넣어 받을 수도 있다
- **YouTube 검색** — API 키 없이 앱 안에서 검색하고 바로 분리

## 설치

**NVIDIA GPU + Docker**가 필요하다. 디스크 15GB 이상.
Windows는 WSL2 백엔드의 Docker Desktop, 리눅스는 nvidia-container-toolkit.

```bash
git clone https://github.com/jw-heo97/demucs_web.git
cd demucs_web
cp .env.example .env          # Windows: copy .env.example .env
docker compose up -d --build
```

<http://127.0.0.1:8080> 으로 접속. 로그인은 없다 — 이 PC에서만 열리고,
다른 기기에서는 아래 Tailscale로 접속한다.

> GPU가 최신 세대(Blackwell/sm_120)가 아니면 `Dockerfile`의 베이스 이미지 태그를
> 맞는 CUDA 버전으로 바꿔야 할 수 있다.

## 설정

`.env`에서 조정한다. 자주 쓰는 것:

| 항목 | 기본값 | 설명 |
|---|---|---|
| `WEB_BIND` | `127.0.0.1` | 그대로 둘 것. `0.0.0.0`으로 열면 Tailscale 접근 제한을 건너뛰어 같은 네트워크의 누구나 쓸 수 있다 |
| `MAX_DURATION_SEC` | `900` | 처리할 곡 길이 상한 |
| `SHIFTS` | `1` | 올리면 분리 품질↑ 시간↑ |
| `JOB_RETENTION_SEC` | `0` | 0이면 결과물을 지우지 않는다(보관함). 양수면 그 초가 지난 작업을 자동 삭제 |

## 외부에서 접속하기 (Tailscale)

포트는 `127.0.0.1`에만 열어 두고(`WEB_BIND` 그대로), 바깥 접속은 Windows 의 Tailscale 이 프록시한다.
프록시가 붙여 주는 헤더로 접속자를 구분하고 접근을 제한한다 ([app/access.py](app/access.py)).

준비: `winget install -e --id Tailscale.Tailscale` → `tailscale up` →
[관리 콘솔](https://login.tailscale.com/admin/dns)에서 **MagicDNS**와 **HTTPS Certificates** 켜기.

| 방식 | 명령 | 누가 들어오나 |
|---|---|---|
| `tailscale serve` | `tailscale serve --bg 8080` | 내 tailnet 에 로그인한 기기. `TAILSCALE_ALLOW_USERS` 로 계정을 더 좁힐 수 있다 |
| `tailscale funnel` | `tailscale funnel --bg 8080` | 인터넷 공개 주소. **접속자 관리 탭에서 만든 초대 링크 + 비밀번호로 등록한 기기만** 들어온다 |

주소는 둘 다 `https://<기기이름>.<tailnet>.ts.net`. 상태는 `tailscale serve status` / `tailscale funnel status`.

funnel 로 들어온 기기는 초대 링크(`/join/<코드>`)에서 이름과 비밀번호를 넣어 등록하면
그 브라우저에 1년짜리 기기 토큰(HttpOnly 쿠키)이 남는다. 기기별로 `view`(보기만) / `edit`
권한을 주고 하나씩 끊을 수 있다. 비밀번호는 IP 별 5회(링크 전체 30회) 틀리면 5분 잠긴다.
등록한 기기도 접속자 관리 화면은 볼 수 없다 (관리자는 tailnet 허용 계정과 이 PC 직접 접속만).

> `ALLOW_FUNNEL=1` 로 두면 등록 없이 funnel 접속을 전부 받는다. 권하지 않는다.
> 포트포워딩이나 `WEB_BIND=0.0.0.0` 으로 직접 여는 것은 여전히 금물이다 — Tailscale 헤더가
> 없어 접근 제한이 전혀 걸리지 않는다.

## 재생 화면

재생 · 플레이리스트 · 송 맵 탭은 **같은 재생 화면**을 쓴다 ([PlayView.tsx](web/src/components/PlayView.tsx)): 파트 반복, 믹서, 코드,
악보(원본 → 음표 → 없으면 마디 칸). 송 맵은 여기에 파형·악보 관리·구성표가 더 붙는다.
키보드 **← →** 로 한 마디씩 옮긴다 (글자를 치는 칸에 있을 때는 제외). 파형에서 Shift+← → 는 보이는 폭의 1/4 씩.

## 합주 (여러 기기 동시 재생)

한 방에서 각자 이어폰을 끼고 같은 곡을 같은 순간에 듣는다. **합주** 탭에서 방을 열거나(재생 탭의 `합주` 는 그 곡으로 연다),
다른 기기에서 **참여** 를 누른다. 방은 하나이고 최대 16대.

- **방을 연 사람만** 곡·재생·이동·속도·구간 반복·예비박과 트랙의 **음소거·솔로**(메트로놈 포함)를 정한다. 볼륨만 각자.
- 늦게 들어오거나 새로고침한 기기는 지금 나오는 자리부터 합류한다.
- 연 사람의 연결이 끊겨도 재생은 이어지고, 10초 뒤부터 다른 사람이 `조작 이어받기` 를 누를 수 있다.
- 방은 서버 메모리에만 있다 — 서버를 다시 켜거나 모두 나간 지 10분이 지나면 닫힌다.
- **소리 맞춤**: 블루투스 이어폰처럼 늦게 들리는 기기는 멈춘 상태에서 `맞춤 소리` 를 켜고, 한쪽 귀는 기준 기기, 다른 쪽 귀는
  내 기기로 들으며 두 소리가 하나가 될 때까지 ±ms 를 맞춘다 (늦으면 +). 기기마다 기억한다.
- **마이크로 한번에 맞추기** (방장): 모두의 이어폰을 방장 기기의 마이크에 대고 `재기` 를 누르면 기기들이 차례로 소리를 내고,
  가장 늦은 기기를 0 으로 두고 나머지의 ±ms 를 한번에 넣는다. 한 마이크로 다 재니 마이크 지연은 상쇄된다
  ([micCalib.ts](web/src/lib/micCalib.ts)). 블루투스는 다시 연결하면 지연이 달라질 수 있으니 그때마다 잰다.

서버는 소리를 보내지 않는다. 기준 시계와 "이 서버 시각에 곡의 이 자리" 라는 약속만 웹소켓(`/api/ensemble`, [ensemble.py](app/ensemble.py))으로
나누고, 각 기기가 자기 시계로 바꿔 예약한다([useConductor.ts](web/src/hooks/useConductor.ts)). 재생 중 4ms 넘게 벌어지면 조금씩 옮겨 맞춘다.
방의 조작은 서버가 방장인지 확인하고, 접속 권한은 다른 API 와 같다.

## 마디별 코드

`코드 찾기` 를 누르면 베이스·나머지 악기(other) 트랙에서 반 마디마다 코드를 찾는다(마디당 최대 2개, [chords.py](app/chords.py)).
**자동 결과는 초안이다** — 7·sus 같은 세부 표기와 악기가 빽빽한 곳은 자주 틀린다. `bass`·`other` 스템과 송 맵이 있어야 한다.

- **표시**: 악보가 있으면 오선 위, 없으면 마디 칸. 악보는 코드를 켰을 때만 줄마다 잘라 사이를 벌린다
  ([scoreCut.ts](web/src/lib/scoreCut.ts)). 윗줄의 꼬리와 아랫줄 글자가 같은 높이에 있는 일이 흔해서 일직선이 아니라 잉크를 피해
  구불구불 자른다. 음표 밑에 적힌 것은 아랫줄 것으로 보므로, 오선 **아래**의 셈여림표(<, >)는 다음 줄에 붙을 수 있다.
- **고치기**: 송 맵에서만. `코드 고치기` 를 켜고 마디를 누르면 아래에 버튼판이 뜬다 — 이 곡에 나온 코드, 근음, 종류, 베이스,
  둘로 나누기, 되돌리기. 누르는 즉시 저장되고 멈춰 있으면 소리로 들려준다. 다시 찾아도 고친 자리는 남는다.
- **저장**: 마디 번호가 아니라 시각으로 저장하고(`_chords.json`), 화면이 지금 송 맵의 마디에 나눈다 — 송 맵을 바꾸거나
  저장하기 전에도 맞는다.

## 상시 서버 + 집 PC 작업자로 나누기

PC 를 계속 켜 두지 않으려면 웹·보관함은 상시 서버(GPU 없음, 예: Oracle 무료 ARM)에 두고,
**분리할 때만 집 PC 가 일한다.** YouTube 다운로드도 집 PC 가 한다 (데이터센터 IP 는 YouTube 가 막는다).

```
폰·노트북 ──▶ 상시 서버 (ROLE=server, torch 없음)  ◀── 작업 가져가기 · 진행 보고 · 결과 올리기 ──  집 PC (ROLE=worker, GPU)
              웹 · 보관함 · 송 맵 · 믹스다운 · AI 악보                                              다운로드 · 분리 · BPM · 스템 추가
```

- 서버: `docker compose -f docker-compose.server.yml up -d --build` (`Dockerfile.server`, 약 2GB)
- 집 PC: `.env` 에 `SERVER_URL`, `WORKER_TOKEN` 을 넣고 `docker compose --profile worker up -d worker`
- `WORKER_TOKEN` 은 양쪽이 같은 값이어야 한다. 서버는 `/api/worker/*` 를 이 값으로만 연다.
- 집 PC 가 꺼져 있으면 작업은 **"작업 PC 기다리는 중"** 으로 대기하다가 PC 가 켜지면 처리된다.
  가져간 뒤 `WORKER_STALL_SEC`(기본 15분) 동안 보고가 없으면 실패로 돌린다.
- 같은 이름의 곡이 이미 있으면 서버가 `-2` 를 붙이고 파일 이름 접두사도 함께 바꾼다.

## AI 악보 (드럼 악보 영상 → 악보 PDF + 송 맵)

드럼 커버 영상처럼 **악보 띠가 화면에 나오는 연주 영상**의 주소를 주면, AI 에이전트가 띠를 모아 악보 PDF 를 만들고
곡 음원에 맞춘 송 맵(1마디 1박·BPM·박자·구간 이름)을 새 버전 `AI 악보` 로 저장한다. 기존 송 맵 버전은 남는다.

- 분리할 때 `✨ AI 악보` 칸에 영상 주소를 넣으면 분리가 끝난 뒤 자동으로 시작한다.
- 이미 있는 곡은 재생 창·송 맵의 `✨ AI 악보` 버튼으로.

`agent` 컨테이너가 [Claude Agent SDK](https://docs.claude.com/en/docs/agent-sdk/overview) 로 돈다. 로그인은 **OAuth(Claude 구독)** —
API 키를 쓰지 않는다. 둘 중 하나로 한 번 설정한다:

```bash
# 1) 토큰 받기 (브라우저 로그인 → 토큰이 출력된다) → .env 의 CLAUDE_CODE_OAUTH_TOKEN 에 넣고 agent 재시작
docker compose run --rm agent claude setup-token
docker compose up -d agent
```

```bash
# 2) 또는 컨테이너 안에서 바로 로그인 (자격 증명은 agent-home 볼륨에 남는다)
docker compose exec -it agent claude
#   → /login 후 종료
```

구성: 결정적인 처리(영상 받기·악보 띠 뽑기·마디선 찾기·소리 맞대기·PDF 만들기)는 [agent/scorevid.py](agent/scorevid.py)·
[app/scorebuild.py](app/scorebuild.py) 가 하고, 에이전트는 그림을 보고 판단한다(악보 위치, 마디선 확인·수정, 반복 띠,
구간 이름, 못갖춘마디). 작업 순서는 스킬 [agent/workspace/.claude/skills/drum-score-video](agent/workspace/.claude/skills/drum-score-video/SKILL.md),
안전장치는 훅([agent/runner.py](agent/runner.py)): score 도구만 허용, 마디 수 검산이 틀리면 저장 거부, 결과 보고 없이 끝내기 거부.

### 여러 마디 한 번에 고치기

편집 칸의 `보기` 로 1·4·8마디를 한 번에 띄운다 (폭에 따라 한 줄에 1·2·4마디, 기기마다 기억). 보라색 테두리가 지금 마디이고
박자·칸·구간·복사·AI 읽기는 그 마디에만 적용된다. `◀ ▶` 는 묶음째 넘기고, `🥁 미리 듣기` 는 띄운 마디를 이어서 되풀이한다.

### 드럼 소리로 미리 듣기

편집 칸의 `🥁 미리 듣기` 는 고른 마디를 드럼 소리로 되풀이한다 (100·75·50%). 듣는 동안 칸을 고치면 바로 바뀌고, 칸을 찍거나
악기 이름을 눌러도 소리가 난다(`찍을 때 소리` 로 끈다). 소리는 실제 드럼 녹음(CC0, [출처](web/src/assets/drums/README.md))이고,
못 받으면 브라우저에서 만든 소리가 난다 ([drumSynth.ts](web/src/lib/drumSynth.ts)). 곡을 재생하면 멈춘다.

소리를 `곡 (드럼 빼고) + 악보 드럼` 으로 바꾸면 곡에서 드럼 스템만 끄고 그 자리에 악보의 드럼을 얹는다 (드럼 스템과 송 맵이 있는 곡).
시각은 곡 재생기의 시계에서 구하고, 멈추면 곡의 속도와 믹서 설정이 원래대로 돌아온다. 크기는 믹서의 드럼 볼륨을 따른다.

하이햇은 `o`(열림)·`+`(닫힘)·`o+`(열자마자 그 박 안에서 닫기, 저장은 `c`), 탐은 ST·MT·LT 로 보인다. 저장 형식의 탐 이름은 `t1`·`t2`·`ft` 그대로다.

### 손으로 그려 고치기 (아이패드 펜)

송 맵 → 악보 편집 → `✏ 편집` → 마디를 누르면 그 마디 아래에 편집 칸이 뜬다. `✍ 그리기`(고른 마디들) 나 `✍ 이 줄`(그 줄 전체,
8마디까지)을 누르면 오선·마디선·박 점선·악기 자리가 그려진 판이 나오고, 펜으로 그린 뒤 `인식` 을 누르면 에이전트가 그림을 읽어
칸으로 바꾼다([agent/recognize.py](agent/recognize.py), 같은 OAuth). 결과를 미리 보고 `적용` → `저장`. 4마디 한 줄에 약 13초.
펜을 한 번 쓰면 손가락 터치는 무시한다(손바닥이 닿아도 그려지지 않게).

## 기술 스택

Python · FastAPI · demucs(htdemucs) · librosa · ffmpeg /
React · TypeScript · Vite / Docker 멀티스테이지(프론트 빌드 → CUDA 런타임)

```bash
cd web && npm install && npm run dev   # 개발 서버, /api는 컨테이너로 프록시
```

## 라이선스

MIT ([LICENSE](LICENSE)).
**저작권 주의** — YouTube 이용약관상 다운로드는 허용되지 않는다. 개인 학습·연습 용도로만 사용할 것.
