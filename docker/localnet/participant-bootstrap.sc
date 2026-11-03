import com.digitalasset.canton.config.NonNegativeDuration
import com.digitalasset.canton.config.RequireTypes.{NonNegativeLong, PositiveInt}

def main(): Unit = {
  val timeout = NonNegativeDuration.ofSeconds(180)
  val interval = NonNegativeDuration.ofSeconds(1)
  application.health.wait_for_initialized()
  utils.retry_until_true(timeout, maxWaitPeriod = interval) {
    val status = dexSequencer.health.status
    status.isInitialized && status.isActive.contains(true)
  }
  application.synchronizers.connect("global", "http://canton:5008")
  utils.retry_until_true(timeout, maxWaitPeriod = interval) {
    application.synchronizers.active("global")
  }

  val allowance = sys.env("LOCALNET_APPLICATION_TRAFFIC_ALLOWANCE_BYTES").toLong
  if (allowance > 0) {
    val member = application.id
    def traffic() =
      dexSequencer.traffic_control.traffic_state_of_members(Seq(member)).trafficStates.get(member)
    utils.retry_until_true(timeout, maxWaitPeriod = interval) { traffic().isDefined }
    val current = traffic().get
    if (current.extraTrafficPurchased.value < allowance) {
      val serial = current.serial.fold(PositiveInt.one)(_.increment)
      dexSequencer.traffic_control.set_traffic_balance(
        member, serial, NonNegativeLong.tryCreate(allowance)
      )
    }
    utils.retry_until_true(timeout, maxWaitPeriod = interval) {
      traffic().exists(_.extraTrafficPurchased.value >= allowance)
    }
  }
  java.nio.file.Files.writeString(java.nio.file.Path.of("/tmp/participant-ready"), "ready")
}
