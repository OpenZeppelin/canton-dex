import com.digitalasset.canton.config.NonNegativeDuration
import com.digitalasset.canton.config.RequireTypes.{NonNegativeLong, PositiveInt}

def main(): Unit = {
  application.health.wait_for_initialized()
  val startupTimeout = NonNegativeDuration.ofSeconds(180)
  val pollInterval = NonNegativeDuration.ofSeconds(1)
  // Splice initializes this sequencer before its validators and Scan are ready.
  // Read current status rather than cached initialized(), and never replay connect.
  println("[participant-bootstrap] waiting for the initialized sequencer")
  utils.retry_until_true(startupTimeout, maxWaitPeriod = pollInterval) {
    val state = dexSequencer.health.status
    state.isInitialized && state.isActive.contains(true)
  }
  println("[participant-bootstrap] sequencer initialized; connecting participant")
  application.synchronizers.connect("global", "http://canton:5008")
  utils.retry_until_true(startupTimeout, maxWaitPeriod = pollInterval) {
    application.synchronizers.active("global")
  }
  println("[participant-bootstrap] participant active on global")

  // LocalNet owns this sequencer. This grants test traffic without a token purchase.
  val member = application.id
  val allowance = NonNegativeLong.tryCreate(1024L * 1024L * 1024L)
  val timeout = NonNegativeDuration.ofSeconds(30)
  def trafficState() =
    dexSequencer.traffic_control.traffic_state_of_members(Seq(member)).trafficStates.get(member)

  utils.retry_until_true(timeout, maxWaitPeriod = pollInterval) { trafficState().isDefined }
  val current = trafficState().get
  if (current.extraTrafficPurchased.value < allowance.value) {
    val serial = current.serial.fold(PositiveInt.one)(_.increment)
    dexSequencer.traffic_control.set_traffic_balance(member, serial, allowance)
  }
  // The cumulative grant survives restarts; consumed traffic is never reset.
  utils.retry_until_true(timeout, maxWaitPeriod = pollInterval) {
    trafficState().exists(_.extraTrafficPurchased.value >= allowance.value)
  }
  java.nio.file.Files.writeString(java.nio.file.Path.of("/tmp/participant-ready"), "ready")
  println("[participant-bootstrap] traffic verified; participant ready")
}
