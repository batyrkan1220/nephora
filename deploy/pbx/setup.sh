#!/usr/bin/env bash
# NEPHORA PBX: Asterisk ↔ Tele2/Altel SIP + браузерный телефон (WebRTC) для админки.
# Запуск на чистом VPS Ubuntu 22.04/24.04 со статическим IP (от root):
#
#   export DOMAIN=pbx.nephora.kz          # A-запись домена → IP этого сервера
#   export EMAIL=you@example.com          # для сертификата Let's Encrypt
#   export TELE2_LOGIN=...                # логин из письма Tele2
#   export TELE2_PASS=...                 # пароль из письма Tele2
#   export PBX_SECRET=...                 # тот же, что в Render (env PBX_SECRET)
#   export TELE2_HOST=almpbx.tele2.kz     # или astpbx.tele2.kz
#   bash setup.sh
#
# Секреты в репозиторий не попадают: они только в переменных окружения при запуске.
set -euo pipefail
: "${DOMAIN:?}" "${EMAIL:?}" "${TELE2_LOGIN:?}" "${TELE2_PASS:?}" "${PBX_SECRET:?}"
TELE2_HOST="${TELE2_HOST:-almpbx.tele2.kz}"
EXT_FROM=101; EXT_TO=130
TELE2_IPS="217.76.70.8,217.76.70.108,185.57.74.8,185.57.74.108,212.96.77.188,212.96.77.238,212.96.68.158,212.96.68.168"

export DEBIAN_FRONTEND=noninteractive
# временно открыть 80 порт для сертификата (Oracle Cloud)
iptables -I INPUT -p tcp --dport 80 -j ACCEPT 2>/dev/null || true
apt-get update -y
apt-get install -y asterisk certbot ufw openssl curl
PUBIP="$(curl -4 -s https://api.ipify.org)"
echo "Публичный IP: $PUBIP"

# --- сертификат для wss:// (браузер требует настоящий TLS) ---
ufw allow 80/tcp >/dev/null || true
certbot certonly --standalone --non-interactive --agree-tos -m "$EMAIL" -d "$DOMAIN"
install -d -o asterisk -g asterisk /etc/asterisk/keys
cat > /etc/letsencrypt/renewal-hooks/deploy/asterisk.sh <<EOF
#!/bin/sh
cp /etc/letsencrypt/live/$DOMAIN/fullchain.pem /etc/letsencrypt/live/$DOMAIN/privkey.pem /etc/asterisk/keys/
chown asterisk:asterisk /etc/asterisk/keys/*.pem
asterisk -rx 'module reload res_http_websocket.so' >/dev/null 2>&1 || true
EOF
chmod +x /etc/letsencrypt/renewal-hooks/deploy/asterisk.sh
/etc/letsencrypt/renewal-hooks/deploy/asterisk.sh

passof() { printf '%s' "ext:$1" | openssl dgst -sha256 -hmac "$PBX_SECRET" -r | cut -c1-24; }

# --- http (WebSocket для браузера) ---
cat > /etc/asterisk/http.conf <<EOF
[general]
enabled=yes
bindaddr=127.0.0.1
bindport=8088
tlsenable=yes
tlsbindaddr=0.0.0.0:8089
tlscertfile=/etc/asterisk/keys/fullchain.pem
tlsprivatekey=/etc/asterisk/keys/privkey.pem
EOF

cat > /etc/asterisk/rtp.conf <<EOF
[general]
rtpstart=10002
rtpend=20000
icesupport=yes
stunaddr=stun.l.google.com:19302
EOF

# --- PJSIP: Tele2 + веб-линии ---
{
cat <<EOF
[global]
type=global
user_agent=NephoraPBX

[transport-udp]
type=transport
protocol=udp
bind=0.0.0.0:5060
external_media_address=$PUBIP
external_signaling_address=$PUBIP

[transport-wss]
type=transport
protocol=wss
bind=0.0.0.0

[tele2-auth]
type=auth
auth_type=userpass
username=$TELE2_LOGIN
password=$TELE2_PASS

[tele2-reg]
type=registration
transport=transport-udp
outbound_auth=tele2-auth
server_uri=sip:$TELE2_HOST
client_uri=sip:$TELE2_LOGIN@$TELE2_HOST
contact_user=$TELE2_LOGIN
expiration=300
retry_interval=60
forbidden_retry_interval=600

[tele2]
type=aor
contact=sip:$TELE2_HOST

[tele2]
type=endpoint
transport=transport-udp
context=from-tele2
disallow=all
allow=alaw,ulaw
outbound_auth=tele2-auth
aors=tele2
from_user=$TELE2_LOGIN
from_domain=$TELE2_HOST
direct_media=no
rtp_symmetric=yes
force_rport=yes
rewrite_contact=yes

[tele2-identify]
type=identify
endpoint=tele2
match=$TELE2_IPS,$TELE2_HOST
EOF
for e in $(seq $EXT_FROM $EXT_TO); do
cat <<EOF

[$e]
type=aor
max_contacts=3
remove_existing=yes

[$e-auth]
type=auth
auth_type=userpass
username=$e
password=$(passof $e)

[$e]
type=endpoint
transport=transport-wss
context=from-web
disallow=all
allow=alaw,ulaw
webrtc=yes
auth=$e-auth
aors=$e
callerid=Nephora $e <$e>
EOF
done
} > /etc/asterisk/pjsip.conf

# --- маршруты: исходящие через Tele2 в формате +77xxxxxxxxx, входящие → все веб-линии ---
RING=$(seq -s '&' -f 'PJSIP/%g' $EXT_FROM $EXT_TO)
cat > /etc/asterisk/extensions.conf <<EOF
[general]
static=yes
writeprotect=yes

[from-web]
exten => _+X.,1,Goto(\${EXTEN:1},1)
exten => _X.,1,Set(NUM=\${FILTER(0-9,\${EXTEN})})
 same => n,GotoIf(\$[\${LEN(\${NUM})} = 10]?n10)
 same => n,GotoIf(\$[\${LEN(\${NUM})} != 11]?bad)
 same => n,GotoIf(\$["\${NUM:0:1}" = "8"]?n8:ok)
 same => n(n10),Set(NUM=7\${NUM})
 same => n,Goto(ok)
 same => n(n8),Set(NUM=7\${NUM:1})
 same => n(ok),Set(REC=/var/spool/asterisk/monitor/\${STRFTIME(\${EPOCH},,%Y%m%d-%H%M%S)}_\${CALLERID(num)}_\${NUM}.wav)
 same => n,MixMonitor(\${REC})
 same => n,Dial(PJSIP/+\${NUM}@tele2,60)
 same => n,Hangup()
 same => n(bad),Playback(invalid)
 same => n,Hangup()

[from-tele2]
exten => _[+0-9a-zA-Z].,1,Goto(from-tele2,incoming,1)
exten => s,1,Goto(from-tele2,incoming,1)
exten => incoming,1,Set(REC=/var/spool/asterisk/monitor/\${STRFTIME(\${EPOCH},,%Y%m%d-%H%M%S)}_in_\${CALLERID(num)}.wav)
 same => n,MixMonitor(\${REC})
 same => n,Dial($RING,45)
 same => n,Hangup()
EOF

# --- firewall ---
# образы Oracle Cloud приходят со своими правилами iptables, которые режут всё, кроме SSH
if dpkg -l netfilter-persistent >/dev/null 2>&1; then
  iptables -P INPUT ACCEPT; iptables -F; netfilter-persistent save >/dev/null 2>&1 || true
  apt-get remove -y netfilter-persistent iptables-persistent >/dev/null 2>&1 || true
fi
ufw --force reset >/dev/null
ufw default deny incoming; ufw default allow outgoing
ufw allow 22/tcp; ufw allow 80/tcp; ufw allow 8089/tcp
for ip in ${TELE2_IPS//,/ }; do ufw allow from "$ip" to any port 5060 proto udp; done
ufw allow 10002:20000/udp
ufw --force enable

install -d -o asterisk -g asterisk /var/spool/asterisk/monitor
systemctl enable asterisk; systemctl restart asterisk; sleep 4
asterisk -rx 'pjsip show registrations' || true

cat <<EOF

=====================================================================
Готово.
1) Отправьте менеджеру Tele2 IP этого сервера для белого списка: $PUBIP
2) В Render добавьте переменные окружения:
     PBX_WSS=wss://$DOMAIN:8089/ws
     PBX_SECRET=(тот же, что использовали здесь)
3) Проверка регистрации:  asterisk -rx 'pjsip show registrations'
   (статус Registered — линия Tele2 подключена)
=====================================================================
EOF
