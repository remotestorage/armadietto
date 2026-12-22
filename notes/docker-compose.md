# Running Armadietto using Docker Compose

## Health check

The `/health` endpoint returns status 200 and body "ok" when Armadietto is healthy.
It returns status 200 and body "blocked" when an over-long synchronous operation has blocked the event loop.
Armadietto is fine to continue handling requests, but this should be investigated.
So that you're alerted to an over-long synchronous operation (and can thus file a bug report), you should set up your health check to check the body of the response, as in the `healthcheck` `test` below.

The `/health` endpoint returns status 503 and body "saturated" when the event loop utilization is high and lag is noticeable.
The `healthcheck` `retries` value of 1 will correctly cause the replica to immediately be marked as "unhealthy".

If you're running a load balancer that checks the `/health` endpoint, and you're running enough replicas, you can configure the load balancer to immediately stop sending requests to a replica that responds 503, so it isn't causing a poor user experience.
If you're only running a few replicas, it may be best to continue passing requests to a saturated replica, to avoid the remaining replicas from being saturated.

Armadietto can normally recover from saturation on its own, so if you use an external monitor, don't restart the container unless the status has continuously been 503 for 5–10 minutes.

## Using NginX for TLS termination

If you run Armadietto behind NginX running TLS termination and get your certificates from Let's Encrypt,
your `docker-compose.yml` file should resemble this (set your S3 keys in `.env` and adjust as needed):

```yaml
services:
  storage:
    image: remotestorage/armadietto-modular:latest
# no container_name because it's replicated
    restart: unless-stopped
    deploy:
      replicas: 2
    networks:
      storage:
    volumes:
      - ./armadietto-conf/:/etc/armadietto/:ro
      - armadietto-logs:/opt/armadietto/logs/:rw
    environment:
      S3_ENDPOINT: s3.amazonaws.com/
      S3_REGION: us-east-1
      S3_ACCESS_KEY: ${S3_ACCESS_KEY}
      S3_SECRET_KEY: ${S3_SECRET_KEY}
      BOOTSTRAP_OWNER: sysadmin@example.com
      NODE_ENV: production
    healthcheck:
      test: ["CMD-SHELL", "body=$$(wget -qO- http://localhost:8000/health?HEALTHCHECK) && [ \"$$body\" = \"ok\" ]"]
      interval: 21s   # not multiple of 2 nor 5
      timeout: 5s
      retries: 1   # saturated or blocked => unhealthy
      start_period: 6s   # >= event loop monitor resolution

  web:
    image: nginx:latest
    container_name: web
    restart: unless-stopped
    networks:
      - storage
    ports:
      - '80:80'
      - '443:443'
    volumes:
      - ./nginx-conf:/etc/nginx/conf.d:ro
      - /var/www:/var/www/:ro
      - /etc/letsencrypt:/etc/letsencrypt:ro
      - /var/log/nginx:/var/log/nginx:rw
    command: |
      /bin/sh -c "exec nginx -g 'daemon off;'"
    healthcheck:
      test: ['CMD', 'curl', '-f', 'http://web/healthz']
      interval: 61s
      timeout: 10s
      retries: 3
      start_period: 15s

  certbot:
    container_name: certbot
    depends_on:
      web: { condition: service_healthy }
    image: certbot/certbot
    networks:
      - certbot
    volumes:
      - /var/www/acme-challenge:/var/www/acme-challenge
      - /etc/letsencrypt:/etc/letsencrypt
      - /var/log/letsencrypt:/var/log/letsencrypt
    command: certonly --webroot --webroot-path=/var/www/acme-challenge --email sysadmin@example.com --agree-tos --non-interactive --cert-name example.com -d example.com -d www.example.com

  restart-notifier:
    container_name: restart-notifier
    image: index.docker.io/deduard/tools:restart-notifier-latest
    restart: unless-stopped
    network_mode: none
    volumes:
      - /var/run/docker.sock:/var/run/docker.sock
      - /var/log/restart-notifier:/var/log/restart-notifier
    environment:
      RUN_ON_STARTUP: "false"
      CRON_SCHEDULE: "13 10 * * 3" # At 05:13am EST on Wednesdays
      CYCLE_PERIOD: "10000" # 10-sec delay between container restarts
      RESTART_CONTAINERS: "certbot,web"
      DISCORD_WEBHOOK_URL: ''
      SLACK_WEBHOOK_URL: ''

networks:
  storage:
  certbot:

volumes:
  armadietto-logs:
```
