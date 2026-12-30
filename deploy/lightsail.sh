#!/usr/bin/env bash
# The demo on a Lightsail machine of its own, from nothing to the link.
#
#   deploy/lightsail.sh up      # create the machine (US$ 12 a month) and deploy
#   deploy/lightsail.sh status  # what there is
#   deploy/lightsail.sh down    # delete the machine and its address
#
# `up` can run again: it creates only what is missing, lets ssh in from the
# address you have now, and deploys what changed. Env: AWS_PROFILE, REGION,
# NAME, DOMAIN and what deploy.sh takes.
set -euo pipefail
cd "$(dirname "$0")/.."

NAME="${NAME:-moq-scte35-demo}"
IP_NAME="$NAME-ip"     # Lightsail names are unique across kinds of resource
export AWS_REGION="${REGION:-us-east-1}" AWS_PAGER=""
BUNDLE=small_3_0        # 2 GB, 2 vCPU, 60 GB, 3 TB of traffic
BLUEPRINT=ubuntu_24_04
KEY="$HOME/.ssh/$NAME"
WAIT_TRIES=60
WAIT_S=5

ls_() { aws lightsail "$@"; }
state() { ls_ get-instances --query "instances[?name=='$NAME'].state.name" --output text; }
address() { ls_ get-static-ips --query "staticIps[?name=='$IP_NAME'].ipAddress" --output text; }
attached_to() { ls_ get-static-ips --query "staticIps[?name=='$IP_NAME'].attachedTo" --output text; }

# wait_for WHAT COMMAND...: until the command succeeds
wait_for() {
	local what="$1"

	shift
	echo "waiting for $what"
	for _ in $(seq "$WAIT_TRIES"); do
		"$@" && return
		sleep "$WAIT_S"
	done
	echo "gave up waiting for $what" >&2
	exit 1
}
is_running() { [[ "$(state)" == running ]]; }
release() { ls_ release-static-ip --static-ip-name "$IP_NAME" >/dev/null; }
takes_ssh() {
	ssh -i "$KEY" -o StrictHostKeyChecking=accept-new -o ConnectTimeout=5 -o BatchMode=yes \
		"ubuntu@$ip" true 2>/dev/null
}

up() {
	local mine found

	mine="$(curl -fsS -m 10 https://checkip.amazonaws.com)"
	[[ "$mine" =~ ^[0-9]+(\.[0-9]+){3}$ ]] || { echo "cannot tell this network's IPv4" >&2; exit 1; }

	[[ -s "$KEY" ]] || ssh-keygen -q -t ed25519 -N '' -C "$NAME" -f "$KEY"
	found="$(state)"
	if [[ -z "$found" ]]; then
		echo "== creating $NAME in $AWS_REGION"
		ls_ create-instances --instance-names "$NAME" --availability-zone "${AWS_REGION}a" \
			--blueprint-id "$BLUEPRINT" --bundle-id "$BUNDLE" --ip-address-type ipv4 \
			--user-data "install -d -m 700 -o ubuntu -g ubuntu /home/ubuntu/.ssh
echo '$(<"$KEY.pub")' >>/home/ubuntu/.ssh/authorized_keys
chown ubuntu:ubuntu /home/ubuntu/.ssh/authorized_keys
chmod 600 /home/ubuntu/.ssh/authorized_keys" >/dev/null
	fi
	wait_for "the machine" is_running
	found="$(address)"
	[[ -n "$found" ]] || ls_ allocate-static-ip --static-ip-name "$IP_NAME" >/dev/null
	[[ "$(attached_to)" == "$NAME" ]] ||
		ls_ attach-static-ip --static-ip-name "$IP_NAME" --instance-name "$NAME" >/dev/null
	ip="$(address)"

	echo "== firewall of $ip: the web and the relay for everyone, ssh for $mine"
	ls_ put-instance-public-ports --instance-name "$NAME" --port-infos \
		"fromPort=22,toPort=22,protocol=tcp,cidrs=$mine/32" \
		"fromPort=80,toPort=80,protocol=tcp,cidrs=0.0.0.0/0" \
		"fromPort=443,toPort=443,protocol=tcp,cidrs=0.0.0.0/0" \
		"fromPort=443,toPort=443,protocol=udp,cidrs=0.0.0.0/0" >/dev/null
	wait_for ssh takes_ssh
	deploy/deploy.sh -i "$KEY" "ubuntu@$ip" ${DOMAIN:+"$DOMAIN"}
}

status() {
	echo "account: $(aws sts get-caller-identity --query Account --output text)"
	ls_ get-instances --query "instances[?name=='$NAME'].[name,state.name,publicIpAddress,bundleId,createdAt]" --output text
	ls_ get-static-ips --query "staticIps[?name=='$IP_NAME'].[name,ipAddress,attachedTo]" --output text
}

down() {
	local machine addr

	status
	machine="$(state)"
	addr="$(address)"
	[[ -z "$machine" ]] || ls_ delete-instance --instance-name "$NAME" >/dev/null
	[[ -z "$addr" ]] || wait_for "the address to be free" release
	[[ -z "$(state)$(address)" ]] || { echo "something is still there: run status" >&2; exit 1; }
	echo "deleted: nothing of $NAME is charged from now on"
}

case "${1:-}" in
up | status | down)
	aws sts get-caller-identity >/dev/null || { echo "log in to AWS first: see deploy/README.md" >&2; exit 1; }
	"$1"
	;;
*) sed -n '2,/^set/s/^# \{0,1\}//p' "$0" >&2; exit 2 ;;
esac
