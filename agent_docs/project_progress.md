# Project Progress

## Goal and current position

Heavy deployment `history-training-replay-20261213` is expanding History beyond the ten imported matches and implementing a separately labeled historical Training replay. The user approved three chronological ten-match Top blocks from jeangelos#LAN's Flex games, released one evaluation at a time and compared with Solo/Duo references only in the demonstration. Preserve VenikH#TPLN's normal link, profile, rank, history and evaluations. Raw source queue 440 and original dates remain intact. The previous measurable-training deployment is complete.

## Status update (2026-12-13)

History import and the development-only Training replay are implemented and pass the full CI checks (backend 148 tests, frontend 70 tests, lints, build). Raw ranked-reference data is local-only and gitignored.

## Next milestone

Finish authenticated History imports/pagination and development-only replay collection/advancement, verify them in disposable databases, then prepare the actual demonstration dataset at block zero for testing. The existing persistent PG16 database at `output/local-runtime/postgres` was safely recovered on port 5433; it contains VenikH#TPLN, cached Diamond rank, no saved primary role and ten stored matches. Riot resolved jeangelos#LAN and returned actual Flex tier Gold; the demonstration uses Gold metrics against Platinum Solo/Duo references without simulating rank. Restore app services at localhost:3000. Never test on the app database or unidentified port 5432.
