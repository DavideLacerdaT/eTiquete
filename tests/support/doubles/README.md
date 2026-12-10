# Dublês exclusivos de testes

Fixtures e simuladores em memória usados para testes determinísticos da interface e dos contratos. Não são importados por `frontend/src/`, `shared/` ou `services/`, não possuem processo HTTP próprio e não entram nas imagens de execução.

Os exemplos contratuais são gerados em `contracts/examples/` por `pnpm fixtures`. Integração real é testada separadamente com PostgreSQL, HTTP e Kafka e dados cadastrados pela API.
